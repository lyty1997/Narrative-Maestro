#!/usr/bin/env bash
# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：仅为独立测试来宾生成固定输入的控制台程序，绝不随产品发布。
set -euo pipefail
umask 077
[[ $# == 3 && $1 =~ ^e03[a-z0-9]+$ && $UID != 0 ]]
id=$1
node=$(realpath "$2")
slot=$(realpath "$3")
[[ ! -e batch-$id && ! -e .batch-$id ]]
mkdir ".batch-$id"
build=.batch-$id
tool=node_modules/esbuild/bin/esbuild
runtime=/home/nm-lab-writer/nm348-e02-ff2/runtime59/node_modules/playwright-core/index.mjs
settings=(--platform=node --format=esm --target=node26 --bundle --minify)
"$tool" scripts/cross-machine/origin-live.ts "${settings[@]}" \
  --alias:playwright-core="$runtime" --external:"$runtime" \
  --alias:@node-rs/xxhash=./scripts/cross-machine/no-redis-digest.ts \
  --banner:js='import {createRequire} from "node:module";const require=createRequire(import.meta.url);' \
  --metafile="$build/worker.json" --outfile="$build/worker.mjs"
"$tool" scripts/cross-machine/batch-console.ts "${settings[@]}" \
  --metafile="$build/console.json" --outfile="$build/console.mjs"
(
  cd "$build"
  "$node" --input-type=module - "$slot" "$runtime" <<'JS'
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {isBuiltin} from 'node:module';
import {clientAddress,dedicatedSlot,parseLabRecord} from '../scripts/cross-machine/dedicated.ts';
const read=(p)=>JSON.parse(readFileSync(p,'utf8'));
const hash=(p)=>createHash('sha256').update(readFileSync(p)).digest('hex');
const node='6ed25b3b5f44fc7cc4802bd4e71535b0a55a0b693f4d60c7f134b0ee06042a33';
const gate='66cfba87d1c339ce1932ba4c9e905f0d4d0d79215eda1dd2e5a414816087b96e';
if(process.platform!=='linux'||process.arch!=='x64'||hash(process.execPath)!==node)throw Error('runtime');
for (const name of ['worker','console']) {
  const [out]=Object.values(read(name+'.json').outputs);
  if(out.imports.some(x=>!isBuiltin(x.path)&&!(name==='worker'&&x.path===process.argv[3])))throw Error('dependency');
}
const slot=parseLabRecord(readFileSync(process.argv[2]),dedicatedSlot);
writeFileSync('pins.json',JSON.stringify({slot,client:clientAddress,gate,node,worker:hash('worker.mjs')}));
writeFileSync('sea.json',JSON.stringify({
  main:'console.mjs',mainFormat:'module',output:'batch',execArgvExtension:'none',
  disableExperimentalSEAWarning:true,useSnapshot:false,useCodeCache:false,
  assets:{worker:'worker.mjs',pins:'pins.json'}
}));
JS
  "$node" --build-sea sea.json
  chmod 0700 batch
  result=0
  ./batch </dev/null > blocked.txt 2>&1 || result=$?
  [[ $result == 1 ]]
  grep -q '^BATCH BLOCKED:' blocked.txt
)
mv -n -- "$build/batch" "batch-$id"
sha256sum "batch-$id" "$build/worker.mjs"
