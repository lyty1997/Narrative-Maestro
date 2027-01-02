#!/usr/bin/env bash
# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：按已复核的普通账号、监听端口和公开绑定制作固定传送程序。不会安装或批准任何程序。
set -euo pipefail
umask 077
# 仅在构建机接受锁定运行时、UID、SSH 端口、传送公钥文件摘要和 OpenSSH 指纹。
[[ $# == 5 && $UID != 0 && $EUID != 0 ]]
unset NODE_OPTIONS NODE_PATH
node=$(realpath -- "$1")
[[ -f $node && -x $node ]]
base=scripts/cross-machine
expected=$(sed -n "s/^const node='\\([0-9a-f]\\{64\\}\\)';$/\\1/p" "$base/pack-batch.sh")
[[ $expected =~ ^[0-9a-f]{64}$ && $(sha256sum -- "$node" | cut -d' ' -f1) == "$expected" ]]
out=.managed-service-entry
mkdir -m0700 -- "$out"
node_modules/esbuild/bin/esbuild "$base/managed-service-entry.ts" \
  --platform=node --target=node26 --bundle --minify --format=esm \
  --metafile="$out/modules.json" --outfile="$out/entry.mjs"
"$node" --input-type=module - "$out" "$2" "$3" "$4" "$5" <<'NODE'
import {readFileSync,writeFileSync} from "node:fs";
import {isBuiltin} from "node:module";
import {join} from "node:path";
const [, , out, accountId, ssh, key, fingerprint]=process.argv;
if(process.platform!=="linux" || process.arch!=="x64" || process.version!=="v26.15.1")throw Error("runtime");
const modules=JSON.parse(readFileSync(join(out,"modules.json"),"utf8"));
const entries=Object.values(modules.outputs);
if(entries.length!==1||entries[0].imports.some(i=>!isBuiltin(i.path)))throw Error("external module");
const sealed=[...readFileSync("scripts/cross-machine/dedicated.ts","utf8").matchAll(/^export const writerInstance = "([a-f0-9-]{36})";$/gm)];
if(sealed.length!==1 || !/^[1-9][0-9]{0,2}$/.test(accountId) || !/^[1-9][0-9]{0,4}$/.test(ssh)
 || Number(ssh)>65535 || !/^[a-f0-9]{64}$/.test(key)
 || !/^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/.test(fingerprint))throw Error("public binding");
writeFileSync(join(out,"entry.json"),JSON.stringify({
  account:"nm-lab-transfer",instance:sealed[0][1],source:"192.168.0.163",uid:Number(accountId),key,fingerprint,port:Number(ssh)
}),{flag:"wx"});
writeFileSync(join(out,"sea.json"),JSON.stringify({
  main:"entry.mjs",mainFormat:"module",output:"nm348-transfer",
  execArgvExtension:"none",disableExperimentalSEAWarning:true,useSnapshot:false,
  useCodeCache:false,assets:{entry:"entry.json"}
}),{flag:"wx"});
NODE
(
  cd "$out"
  "$node" --build-sea sea.json
  chmod 0500 nm348-transfer
  # 未进入核准专机和真实无命令会话时既不能收件，也不打印请求。
  for arg in /usr/local/bin/nm348-transfer rejected; do
    status=0
    ./nm348-transfer -c "$arg" </dev/null >refusal.log 2>&1 || status=$?
    [[ $status == 1 && ! -s refusal.log ]]
  done
  sha256sum nm348-transfer
)
