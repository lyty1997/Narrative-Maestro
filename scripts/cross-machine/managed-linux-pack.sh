#!/usr/bin/env bash
# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：在非特权构建机用锁定运行时组装一次性回执身份准备程序，无网络、无候选输入。
set -euo pipefail
umask 077
[[ $# == 1 && $UID != 0 && $EUID != 0 ]]
node=$(realpath -- "$1")
[[ -x $node && -f $node ]]
out=.managed-linux-prepare
mkdir -m 0700 -- "$out"
# 固定值仍以受测短批和 E01 的既有记录为准，匹配失败时停止，不能改用本机当前值。
batch=scripts/cross-machine/pack-batch.sh
expected=$(sed -n "s/^const node='\\([0-9a-f]\\{64\\}\\)';$/\\1/p" "$batch")
[[ $expected =~ ^[0-9a-f]{64}$ && $(sha256sum -- "$node" | cut -d' ' -f1) == "$expected" ]]
unset NODE_OPTIONS NODE_PATH
node_modules/esbuild/bin/esbuild scripts/cross-machine/managed-linux-prepare.ts \
  --platform=node --target=node26 --bundle --minify --format=esm \
  --metafile="$out/modules.json" --outfile="$out/prepare.mjs"
"$node" --input-type=module - "$out" "$expected" <<'NODE'
import {readFileSync,writeFileSync} from "node:fs";
import {isBuiltin} from "node:module";
import {join} from "node:path";
const [, , out, node]=process.argv;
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
writeFileSync(join(out,"pins.json"),JSON.stringify({node,gate,hostKey}),{flag:"wx"});
writeFileSync(join(out,"sea.json"),JSON.stringify({
  main:"prepare.mjs",mainFormat:"module",output:"nm348-writer-prepare",
  execArgvExtension:"none",disableExperimentalSEAWarning:true,useSnapshot:false,
  useCodeCache:false,assets:{preparation:"pins.json"}
}),{flag:"wx"});
NODE
(
  cd "$out"
  "$node" --build-sea sea.json
  chmod 0700 nm348-writer-prepare
  status=0
  ./nm348-writer-prepare </dev/null >refusal.log 2>&1 || status=$?
  [[ $status == 1 ]]
  grep -Fxq 'NM348 PREPARE BLOCKED SCOPE - PRESERVE CURRENT STATE' refusal.log
  sha256sum nm348-writer-prepare
)
