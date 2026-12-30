#!/usr/bin/env bash
# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：以人工独立核对的公开摘要封装一次性停用账号准备程序，不读取私钥或受测制品。
set -euo pipefail
umask 077
# 参数依次是锁定 Node、控制机地址、传送公钥文件摘要、SSH 指纹、164 回执公钥文件摘要。
[[ $# == 5 && $UID != 0 && $EUID != 0 ]]
node=$(realpath -- "$1")
[[ -f $node && -x $node ]]
out=.managed-service-transfer
batch=scripts/cross-machine/pack-batch.sh
expected=$(sed -n "s/^const node='\\([0-9a-f]\\{64\\}\\)';$/\\1/p" "$batch")
[[ $expected =~ ^[0-9a-f]{64}$ && $(sha256sum -- "$node" | cut -d' ' -f1) == "$expected" ]]
unset NODE_OPTIONS NODE_PATH
mkdir -m 0700 -- "$out"
node_modules/esbuild/bin/esbuild scripts/cross-machine/managed-service-transfer.ts \
  --platform=node --target=node26 --bundle --minify --format=esm \
  --metafile="$out/modules.json" --outfile="$out/transfer.mjs"
"$node" --input-type=module - "$out" "$expected" "$2" "$3" "$4" "$5" <<'NODE'
import {readFileSync,writeFileSync} from "node:fs";
import {isBuiltin} from "node:module";
import {join} from "node:path";
const [, , out, node, source, key, fingerprint, writer]=process.argv;
if (process.platform!=="linux" || process.arch!=="x64" || process.version!=="v26.15.1")throw Error("runtime");
const modules=JSON.parse(readFileSync(join(out,"modules.json"),"utf8"));
const entries=Object.values(modules.outputs);
if(entries.length!==1 || entries[0].imports.some(i=>!isBuiltin(i.path)))throw Error("external module");
function pin(file,re){
  const all=[...readFileSync("scripts/cross-machine/"+file,"utf8").matchAll(re)];
  if(all.length!==1)throw Error("fixed input");
  return all[0][1];
}
const gate=pin("pack-batch.sh",/^const gate='([a-f0-9]{64})';$/gm);
const hostKey=pin("dedicated.ts",/^const writerKey = "([a-f0-9]{64})";$/gm);
if(!/^192\.168\.0\.163$/.test(source) || !/^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/.test(fingerprint)
  || ![writer,key].every(s=>/^[a-f0-9]{64}$/.test(s))||new Set([node,gate,hostKey,key,writer]).size!==5)
  throw Error("public binding");
writeFileSync(join(out,"transfer.json"),JSON.stringify({node,gate,hostKey,source,key,fingerprint,writer}),{flag:"wx"});
writeFileSync(join(out,"sea.json"),JSON.stringify({
  main:"transfer.mjs",mainFormat:"module",output:"nm348-transfer-prepare",
  execArgvExtension:"none",disableExperimentalSEAWarning:true,useSnapshot:false,
  useCodeCache:false,assets:{transfer:"transfer.json"}
}),{flag:"wx"});
NODE
(
  cd "$out"
  "$node" --build-sea sea.json
  chmod 0700 nm348-transfer-prepare
  status=0
  ./nm348-transfer-prepare </dev/null >refusal.log 2>&1 || status=$?
  [[ $status == 1 ]]
  grep -Fxq 'NM348 TRANSFER BLOCKED SCOPE - PRESERVE CURRENT STATE' refusal.log
  sha256sum nm348-transfer-prepare
)
