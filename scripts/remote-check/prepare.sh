#!/usr/bin/env bash
# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：仅在测试来宾里由管理员准备真实系统服务，用原生终端验证取消、回退、状态和重复执行。
set -euo pipefail
[[ "$(cat /sys/class/dmi/id/product_serial)" == nm-test-521 && "$(findmnt -nro SOURCE /mnt)" == /dev/vdb1 ]]
[[ "$(hostname -s)" == nm521 && "$EUID" == 0 && "$PWD" == /opt && -f /mnt/prepare.sh ]]
[[ "$(findmnt -nro FSTYPE /opt)" == tmpfs && ! -e /etc/narrative-maestro ]]
export SYSTEMD_COLORS=0 LC_ALL=C.UTF-8
frag=/etc/ssh/sshd_config.d/00-narrative-maestro.conf
custom=/etc/ssh/sshd_config.d/80-local-test.conf
transport=/etc/narrative-maestro/transport.json
authorized=/etc/narrative-maestro/authorized_keys
tp=/etc/tmpfiles.d/narrative-maestro.conf
setup=/opt/maestro-writer
[[ ! -e "$frag" && ! -e "$custom" && ! -e "$tp" ]]
if [[ -d /mnt/admin ]]; then
  (cd /mnt/admin && sha256sum -c SHA256SUMS)
  install -m 755 /mnt/admin/maestro-{writer,gate} /opt
else
  /opt/node --build-sea /mnt/gate.json
  gate_digest="$(sha256sum /opt/maestro-gate | cut -d' ' -f1)"
  sed "s/__NM_TEST_GATE_DIGEST__/$gate_digest/g" /mnt/writer.mjs > /opt/writer.mjs
  /opt/node --build-sea /mnt/writer.json
  chmod 755 /opt/maestro-{writer,gate}
fi
# 两个服务盘使用来宾账号表看不到的 999。模拟其现有进程，准备时须避开此编号。
if getent passwd 999; then exit 1; fi
setpriv --reuid=999 --regid=999 --clear-groups /bin/sleep 1600 &
previous_service=$!
tty_check(){
  local name="$1" expected="$2" text="$3" command="$4" answers="${5:-}" status=0
  printf '%s' "$answers" | timeout 160 /usr/bin/script -efqc "$command" /dev/null > "/opt/tty-$name.log" || status="$?"
  [[ "$status" == "$expected" ]] && grep -Fq "$text" "/opt/tty-$name.log" || { echo "NM-FAILED $name" >&3; exit 1; }
  if [[ "$expected" != 0 ]] && grep -Fq '写作机已就绪' "/opt/tty-$name.log"; then exit 1; fi
  echo "NM-CHECK $name" >&3
}
untouched(){
  ! getent passwd nm-writer && ! getent group nm-writer || return 1
  for path in /etc/narrative-maestro /usr/local/lib/narrative-maestro "$tp" "$frag" /run/narrative-maestro /run/narrative-maestro-setup.lock; do
    test ! -e "$path"
  done
}
# 模拟来宾缺少 OpenSSH 服务端时只遮住本次命令的 /usr/sbin。
phase=prerequisites
untouched
unshare --mount --propagation private /bin/bash -ceu '
  mount -t tmpfs none /usr/sbin
  cd /opt
  status=0
  /usr/bin/script -efqc "/opt/maestro-writer prepare" /dev/null </dev/null >no-server.log || status=$?
  [[ "$status" == 1 ]]
  grep -Fq "缺少 OpenSSH 服务端" no-server.log'
echo NM-CHECK missing >&3
tty_check inactive 1 "SSH 服务未运行" "$setup inspect"
test "$(systemctl show -p MainPID --value ssh.service)" = 0
if printf 'nobody\nPREPARE\n' | "$setup" prepare >noninteractive 2>&1; then exit 1; fi
grep -Fq "本机终端" noninteractive
untouched

# 只有测试管理员会启动这个临时实例。真实设置程序不能启用或启动服务。
printf '# ordinary\n' > "$custom"
install -d -o nobody -g nogroup -m 700 /home/author/.ssh
printf 'retained\n' > /home/author/.ssh/known_hosts
printf 'retained\n' > /home/author/.ssh/config
chown nobody:nogroup /home/author/.ssh/*
original(){
  sha256sum /home/author/.ssh/* /etc/ssh/sshd_config "$custom" /etc/ssh/sshd_config.d/5*.conf /etc/ssh/sshd_config.d/6*.conf
  /usr/sbin/sshd -T -C user=nobody,host=localhost,addr=127.0.0.1,laddr=127.0.0.1,lport=22 | sha256sum
}
# 仅在这台临时来宾上令内外端口一致，以原样传输答复。没有更改宿主服务。
mapped="$(cat /mnt/port)"
[[ "$mapped" =~ ^[0-9]{4,5}$ && "$mapped" -gt 1024 && "$mapped" -lt 65536 ]]
printf 'Port %s\n' "$mapped" >/etc/ssh/sshd_config.d/79-isolated-port.conf
systemctl daemon-reload
systemctl restart ssh.socket
systemctl start ssh.service
sleep .5
before="$(original)"
tty_check inspect 1 "缺少专用入口" "$setup inspect"
tty_check nonadmin 1 "以管理员身份" "setpriv --reuid=nobody --regid=nogroup --clear-groups $setup prepare" $'nobody\nPREPARE\n'
tty_check remote 1 "本机终端" "SSH_TTY=fixture $setup prepare" $'nobody\nPREPARE\n'
tty_check root 1 "普通 Linux 用户名，不能" "$setup prepare" $'root\nPREPARE\n'
tty_check cancel 0 "已取消，未写入" "$setup prepare" $'nobody\nNO\n'
grep -Fq '输入 PREPARE' /opt/tty-cancel.log
untouched
test "$(original)" = "$before"
mkdir -m 700 /run/narrative-maestro-setup.lock
tty_check busy 1 "尚未结束" "$setup prepare" $'nobody\nPREPARE\n'
rmdir /run/narrative-maestro-setup.lock
untouched

phase=conflict
echo '# reserved' >"$frag"
tty_check conflict 1 "不完整或存在冲突" "$setup prepare" $'nobody\nPREPARE\n'
test "$(cat "$frag")" = '# reserved'
unlink "$frag"
untouched
printf 'PermitUserEnvironment yes\n' >> "$custom"
/usr/sbin/sshd -t
systemctl reload ssh.service
sleep .5
bad="$(original)"
phase=rollback
tty_check rollback 1 "已回退本次改动" "$setup prepare" $'nobody\nPREPARE\n'
untouched
test "$(original)" = "$bad"
printf '# ordinary\n' > "$custom"
systemctl reload ssh.service
sleep .5
test "$(original)" = "$before"

phase=prepare
tty_check pending 1 "尚未连上写作服务" "$setup prepare" $'nobody\nPREPARE\n'
test -f "$authorized" && test ! -s "$authorized"
test -f "$transport"
test "$(id -u nm-writer)" != 999
test "$(id -g nm-writer)" != 999
test "$(ps -o uid= -p "$previous_service" | xargs)" = 999
kill -TERM "$previous_service"
wait "$previous_service" || test "$?" = 143
echo NM-CHECK separate >&3
test "$(original)" = "$before"
cmp /opt/maestro-gate /usr/local/lib/narrative-maestro/maestro-gate
cmp /mnt/writer "$frag"
# 模拟开机恢复运行目录，不启动新服务。
rmdir /run/narrative-maestro
systemd-tmpfiles --create "$tp"
managed(){
  sha256sum "$frag" "$tp" "$transport" "$authorized"
  stat -c '%i:%u:%g:%a' "$frag" "$tp" "$transport" "$authorized" /run/narrative-maestro /usr/local/lib/narrative-maestro/maestro-gate
  getent passwd nm-writer
}
snapshot="$(managed)"
tty_check repeat 1 "已有专用入口" "$setup prepare"
test "$(managed)" = "$snapshot"
phase=stale
echo '# unloaded' >> "$custom"
/usr/sbin/sshd -t
tty_check stale 1 "未核实 SSH 服务已加载" "$setup status"
printf '# ordinary\n' > "$custom"
systemctl reload ssh.service
sleep .5
chmod 660 "$transport"
tty_check incomplete 1 "不完整或存在冲突" "$setup prepare" $'nobody\nPREPARE\n'
test "$(stat -c %a "$transport")" = 660
chmod 640 "$transport"
test "$(managed)" = "$snapshot"
test "$(original)" = "$before"
test ! -e /run/narrative-maestro-setup.lock
echo NM-PREPARED >&3

verify_prepared_service() {
  tty_check online 0 "写作机已就绪" "$setup status"
  snapshot="$(managed)"
  tty_check idempotent 0 "已有专用入口" "$setup prepare"
  test "$(managed)" = "$snapshot"
  # 登记在磁盘上格式正确，但设备编号与实际身份不匹配时不得报已就绪。
  cp "$transport" /opt/prepared.json
  sed -E 's/"deviceId":"[^"]+"/"deviceId":"00000000-0000-4000-8000-000000000111"/' /opt/prepared.json > "$transport"
  ! cmp -s /opt/prepared.json "$transport" || return 1
  tty_check wrongdevice 1 "登记不一致" "$setup status"
  cat /opt/prepared.json > "$transport"
  test "$(managed)" = "$snapshot"
  test "$(original)" = "$before"
  echo NM-VERIFIED >&3
  install -m 600 /mnt/request.json /opt/request.json
  local code path
  code="$(sha256sum /opt/request.json |cut -c1-12)"
  path=/opt/request.json
  tty_check verifywrong 1 "校验码不符" "$setup approve" "$path"$'\nwrong\n'
  tty_check cancelapprove 0 "已取消" "$setup approve" "$path"$'\n'"$code"$'\nL\n隔离写作机\nNO\n'
  test "$(managed)" = "$snapshot"
  tty_check approve 0 "已导出连接信息" "$setup approve" "$path"$'\n'"$code"$'\nL\n隔离写作机\nALLOW\n/opt\n'
  test "$(wc -l < "$authorized")" = 2
  snapshot="$(managed)"
  tty_check retry 0 "同一申请已经登记" "$setup approve" "$path"$'\n'"$code"$'\n\n'
  printf ' ' >> "$path"
  tty_check conflictrequest 1 "同号申请" "$setup approve" "$path"$'\n'
  tty_check waiting 0 "待核对" "$setup status"
  test "$(managed)" = "$snapshot" && test "$(original)" = "$before"
  # 第二个只写串口仅导出答复文件原始字节，不经命令提示、日志或共享剪贴板。
  test "$(find /opt -maxdepth 1 -name 'maestro-answer-*.json' | wc -l)" = 1
  stty -F /dev/ttyS1 raw 115200
  cat /opt/maestro-answer-*.json >/dev/ttyS1
}

# 仅在隔离来宾中对照错误的“只删公钥”。原前台仍在线，状态不得报告就绪。
remove_key_only(){
  cmp /mnt/keys <(head -n1 "$authorized")
  test "$(wc -l < "$authorized")" = 2
  cp "$authorized" /opt/keys-before-control
  cat /mnt/keys > "$authorized"
  tty_check keyonly 1 "公钥缺失" "$setup status"
  echo NM-KEYGONE >&3
}

remove_enrolled_device(){
  local id answer snapshot
  answer="$(find /opt -maxdepth 1 -name 'maestro-answer-*.json' -print -quit)"
  id="$(/opt/node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).device_id)' "$answer")"
  test "${#id}" = 36
  snapshot="$(managed)"
  tty_check cancelremove 0 "未移除" "$setup remove" "$id"$'\nNO\n'
  test "$(managed)" = "$snapshot"
  # 对照到此结束，设备尚未禁用。恢复本来宾的两条受管登记，再演练完整清理与故障。
  cat /opt/keys-before-control > "$authorized"
  tty_check beforeremove 0 "写作机已就绪" "$setup status"
  psql_db <<'SQL'
CREATE FUNCTION public.nm_test_clear_pause() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,pg_temp AS $body$
BEGIN
  IF OLD.disabled_at IS NOT NULL AND NEW.display_name='已移除' THEN RETURN NULL; END IF;
  RETURN NEW;
END
$body$;
CREATE TRIGGER nm_test_clear_pause BEFORE UPDATE ON public.cli_devices
  FOR EACH ROW EXECUTE FUNCTION public.nm_test_clear_pause();
SQL
  tty_check failremove 1 "已禁用待清理" "$setup remove" "$id"$'\nREMOVE\n'
  tty_check disabled 1 "已禁用待清理" "$setup status"
  cmp /opt/keys-before-control "$authorized"
  psql_db -c 'DROP TRIGGER nm_test_clear_pause ON public.cli_devices; DROP FUNCTION public.nm_test_clear_pause();'
  echo NM-DISABLED >&3
  tty_check remove 0 "旧连接已停止" "$setup remove" "$id"$'\nREMOVE\n'
  cmp /mnt/keys "$authorized"
  tty_check removed 0 "已移除" "$setup status"
  ! grep -Fq '待清理' /opt/tty-removed.log || return 1
  snapshot="$(managed)"
  tty_check repeatremove 0 "该设备已移除" "$setup remove" "$id"$'\n'
  tty_check rejectold 1 "原设备已移除" "$setup approve" $'/opt/request.json\n'
  test "$(managed)" = "$snapshot" && test "$(original)" = "$before"
  echo NM-REMOVED >&3
}
