#!/usr/bin/env bash
# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：在一次性 Linux 虚拟机中运行真实受限入口、回环服务与隔离数据库。
set -euo pipefail
umask 077
[[ "$(cat /sys/class/dmi/id/product_serial)" == nm-test-521 && "$(findmnt -nro SOURCE /mnt)" == /dev/vdb1 ]]
[[ "$(hostname -s)" == nm521 && "$EUID" == 0 ]]
mount -t tmpfs -o size=2100m,mode=755 tmpfs /opt
cd /opt
exec 3>/dev/ttyS0
exec >/opt/fixture.log 2>&1
phase=runtime
on_exit() {
  local status=$?
  if (( status )); then echo "NM-FAILED $phase" >&3; fi
}
trap on_exit EXIT
trap 'exit 1' TERM INT

# 来宾不联网。所有程序和测试数据都只在这个快照内使用。
dpkg-deb -x /mnt/atomic.deb /opt/atomic
install -m 644 atomic/usr/lib/x86_64-linux-gnu/libatomic.so.1 /usr/lib/x86_64-linux-gnu/libatomic.so.1
install -m 755 /mnt/node node
./node --version
if [[ ! -f /mnt/prepare.sh ]]; then ./node --build-sea /mnt/gate.json; fi
echo NM-RUNTIME >&3

phase=sshd
if [[ -f /mnt/prepare.sh ]]; then
  # 仅来自独立的准备向导演练。保留管理员预设路径作为 #521 的对照。
  source /mnt/prepare.sh
  phase=fixture
  install -o root -g nm-writer -m 640 /mnt/keys /etc/narrative-maestro/authorized_keys
  echo "NM-HOST $(cut -d' ' -f1-2 /etc/ssh/ssh_host_ed25519_key.pub)" >&3
else
mkdir -p -m 755 /run/sshd
install -d -m 755 /etc/narrative-maestro /usr/local/lib/narrative-maestro /var/empty
install -o root -g root -m 755 /opt/maestro-gate /usr/local/lib/narrative-maestro/maestro-gate
install -o root -g root -m 644 /mnt/keys /etc/narrative-maestro/authorized_keys
# 所有测试服务共用本来宾的进程空间。不能复用 PostgreSQL 与 Valkey 盘内的 999。
groupadd --system --gid 777 nm-writer
useradd --system --uid 777 --gid nm-writer --no-create-home -d /var/empty -p '*' -s /usr/local/lib/narrative-maestro/maestro-gate nm-writer
install -d -o nobody -g nm-writer -m 2750 /run/narrative-maestro
ssh-keygen -q -N '' -t ed25519 -f /etc/narrative-maestro/key -C host
cat >/opt/sshd.conf <<'CONF'
Port 2233
ListenAddress 10.0.2.15
HostKey /etc/narrative-maestro/key
PidFile /opt/sshd.pid
LogLevel ERROR
AllowUsers nm-writer
PermitUserEnvironment no
AllowAgentForwarding no
Subsystem sftp internal-sftp
CONF
cat /mnt/writer >>/opt/sshd.conf
/usr/sbin/sshd -t -f /opt/sshd.conf
/usr/sbin/sshd -T -f /opt/sshd.conf -C user=nm-writer,host=nm521,addr=10.0.2.2 >/opt/settings.log
for setting in "disableforwarding yes" "exposeauthinfo yes" "permittty no" "forcecommand /usr/local/lib/narrative-maestro/maestro-gate" \
  "allowtcpforwarding no" "allowstreamlocalforwarding no" "allowagentforwarding no" "x11forwarding no" \
  "permittunnel no" "permituserrc no" "permitopen none" "permitlisten none" "clientaliveinterval 5" "clientalivecountmax 2"; do
  grep -Fqx "$setting" /opt/settings.log || { echo "NM-MISSING $setting" >&3;exit 1; }
done
/usr/sbin/sshd -e -f /opt/sshd.conf
echo "NM-HOST $(cut -d' ' -f1-2 /etc/narrative-maestro/key.pub)" >&3
fi
sed "s/TRANSPORT_UID/$(id -u nm-writer)/" /mnt/registry.json > /opt/registry
install -m 640 -o root -g nogroup /opt/registry /etc/narrative-maestro/transport.json
echo NM-GATE >&3

phase=containers
# 两个数据盘仅为按摘要导出的公开程序，与写作机的用户目录和数据库无关。
install -d -m 700 /opt/services
activate() {
  local root="/opt/services/$1"
  mkdir -m 755 "$root"
  (umask 022; tar -xf "$2" --no-same-owner -C "$root")
  mkdir -p -m 755 "$root"/{dev,tmp,proc,run}
  for device in null random urandom; do
    touch "$root/dev/$device"
    mount --bind "/dev/$device" "$root/dev/$device"
  done
  chmod 755 "$root/dev"
  mkdir -p -m 700 "$root/data"
  chown "$3" "$root/data" "$root/tmp"
}
activate pg /dev/vdc 999:999
activate vk /dev/vdd 999:1000
cd /opt/services
mkdir -p -m 700 pg/dev/shm
chown 999:999 pg/dev/shm
password="$(openssl rand -hex 24)"
echo "$password" >pg/data-pass
chown 999:999 pg/data-pass
echo "requirepass $password" >vk/init.conf
chown 999:1000 vk/init.conf
pg() { chroot --userspec=postgres:postgres pg "/usr/lib/postgresql/16/bin/$1" "${@:2}"; }
psql_db() { pg psql -X -v ON_ERROR_STOP=1 -q -U postgres -h /tmp -d postgres "$@"; }
valkey_cli() { VALKEYCLI_AUTH="$password" chroot --userspec=valkey:valkey vk /usr/local/bin/valkey-cli "$@"; }

phase=postgres
pg initdb -D /data --locale=C -E UTF8 --no-sync --auth-local=trust --auth-host=scram-sha-256 --pwfile=/data-pass
pg pg_ctl -D /data -o '-c jit=off -c listen_addresses=127.0.0.1 -c unix_socket_directories=/tmp -c shared_buffers=32MB -F' -w -t 140 -l /data/db.log start
chroot --userspec=valkey:valkey vk /usr/local/bin/valkey-server /init.conf --bind 127.0.0.1 --dir /data --save "" --daemonize yes --logfile /data/v.log
[[ "$(valkey_cli ping)" == PONG ]]
NM_MARKER="nm521-$(openssl rand -hex 12)"
printf "COMMENT ON DATABASE postgres IS '%s';" "$NM_MARKER" | psql_db
NM_CLUSTER="$(psql_db -tAXc "SELECT system_identifier FROM pg_control_system()")"
export NM_MARKER NM_CLUSTER NM_GUEST=isolated-521
export DATABASE_URL="postgres://postgres:$password@127.0.0.1/postgres"
export APP_DATABASE_URL="postgres://app_user:$password@127.0.0.1/postgres"
export SYSTEM_DATABASE_URL="postgres://system_role:$password@127.0.0.1/postgres"
export VALKEY_URL="redis://:$password@127.0.0.1:6379"

phase=migrations
install -d -m 750 -g nogroup /opt/sql
tar -xf /mnt/migrations.tar -C /opt/sql
chgrp -R nogroup /opt/sql
chmod 750 /opt/sql
chmod 640 /opt/sql/*.sql
install -m 640 -g nogroup /mnt/fixture.mjs /opt/fixture.mjs
guest() { setpriv --reuid=nobody --regid=nogroup --clear-groups /opt/node /opt/fixture.mjs "$@"; }
guest init
printf "ALTER ROLE app_user LOGIN PASSWORD '%s';ALTER ROLE system_role LOGIN PASSWORD '%s';" "$password" "$password" | psql_db
echo "NM-MIGRATED $(psql_db -tAXc 'SELECT count(*) FROM nm_meta.schema_migrations')" >&3

phase=files
# 单独检查普通文件权限。固定登录程序未获得服务的数据库环境、测试代码和他人目录。
install -d -m 700 -o nobody -g nogroup /home/fixture
echo private > /home/fixture/book
for path in /home/fixture/book /opt/fixture.mjs /opt/services/pg/data-pass /etc/narrative-maestro/transport.json; do
  env -i /usr/bin/setpriv --reuid=nm-writer --regid=nm-writer --clear-groups /usr/bin/test ! -r "$path"
done
for path in /etc/narrative-maestro /usr/local/lib/narrative-maestro/maestro-gate /run/narrative-maestro /var/empty; do
  env -i /usr/bin/setpriv --reuid=nm-writer --regid=nm-writer --clear-groups /usr/bin/test ! -w "$path"
done
if pgrep -u nm-writer; then exit 1; else test "$?" = 1; fi
echo NM-ISOLATED >&3
phase=author
guest 2>&1 | tee /opt/api.log | grep --line-buffered -xE 'NM-(READY|ENROLLED|REMINDER|ENDED|REVOKED|REMOVEKEY|STILLIVE|PRESERVED|COMMITTED|LINK-DOWN|REAPED [0-9]+|RECEIVED-ONCE|ACCOUNT|FAILED (process|disconnect|carrier))' |
  while IFS= read -r marker; do
    if [[ "$marker" == NM-READY && -f /mnt/prepare.sh ]]; then
      verify_prepared_service
    elif [[ "$marker" == NM-REMOVEKEY ]]; then
      remove_key_only
    elif [[ "$marker" == NM-STILLIVE ]]; then
      remove_enrolled_device
    fi
    echo "$marker" >&3
  done
phase=logs
grep -Fq '"event":"api.request_completed"' /opt/api.log
grep -Fq '"error_code":"cli.grant_invalid"' /opt/api.log
if LC_ALL=C grep -Eq '[A-Za-z0-9_+-]{43}|"([Pp]roof|pair_code|[Aa]uthorization|secret|question|text|content)"|PRIVATE KEY' /opt/api.log; then exit 1; else test "$?" = 1; fi
if grep -Fqf /mnt/fixtures /opt/api.log; then exit 1; else test "$?" = 1; fi
echo NM-LOGS >&3
phase=cleanup
test ! -e /run/narrative-maestro/cli.sock
command -v pgrep
for attempt in {1..20}; do
  if ! pgrep -u nm-writer; then break; fi
  sleep 0.25
done
if pgrep -u nm-writer; then exit 1; else test "$?" = 1; fi
pg pg_ctl -D /data stop
valkey_cli shutdown nosave
if [[ -f /mnt/prepare.sh ]]; then
  tty_check stopped 1 "尚未连上写作服务" "$setup status"
  systemctl stop ssh.socket ssh.service
else
  kill -TERM "$(cat /opt/sshd.pid)"
fi
echo NM-FINISHED >&3
