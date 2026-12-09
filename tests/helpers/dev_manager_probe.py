# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：对开发进程的信号、父子关系与最终回收做 Linux 黑盒验证。

import ctypes, json, os, pathlib, pty, select, shutil, signal, subprocess, sys, tempfile, time

repo=pathlib.Path(__file__).resolve().parents[2]
ctypes.CDLL(None).prctl(36,1,0,0,0)

def interrupted(_signal, _frame):
 raise SystemExit('probe interrupted')

signal.signal(signal.SIGTERM, interrupted)

def fixture(delay):
 root=pathlib.Path(tempfile.mkdtemp(prefix='nm-manager-smoke-'))
 for d in ['scripts','apps/api/src','apps/web/node_modules/next/dist/bin','packages/core/src','packages/core/config','packages/shared/src','packages/llm/src']:(root/d).mkdir(parents=True,exist_ok=True)
 for f in ['dev.sh','dev-manager.mjs','api-watch.mjs']:shutil.copyfile(repo/'scripts'/f,root/'scripts'/f)
 (root/'scripts/lib').mkdir()
 for f in ['process-group.mjs','next-options.mjs','managed-next.mjs']:
  shutil.copyfile(repo/'scripts/lib'/f,root/'scripts/lib'/f)
 (root/'node_modules').symlink_to(repo/'node_modules',target_is_directory=True)
 (root/'apps/api/node_modules').symlink_to(repo/'apps/api/node_modules',target_is_directory=True)
 (root/'package.json').write_text(json.dumps({'private':True,'scripts':{'dev':'exec bash scripts/dev.sh'}}))
 (root/'pnpm-workspace.yaml').write_text("packages:\n  - 'apps/*'\n")
 for name in ['api','web']:
  (root/f'apps/{name}/package.json').write_text(json.dumps({'name':f'nm-{name}-probe','private':True,
   'scripts':{'dev':f'exec bash ../../scripts/dev.sh {name}'}}))
 (root/'apps/api/src/server.ts').write_text('''import {writeFileSync} from 'node:fs';
console.log('API_READY pid='+process.pid);let closing=false;
for(const s of ['SIGINT','SIGTERM']) process.on(s,()=>{console.log('API_SIGNAL '+s);if(closing)return;closing=true;setTimeout(()=>{writeFileSync('API_CLEANED','yes');console.log('API_CLEANED');process.exit(0)},DELAY)});
setInterval(()=>{},1000);
'''.replace('DELAY',str(delay)))
 (root/'apps/web/node_modules/next/dist/bin/next').write_text('''const {spawn}=require('node:child_process');
const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});
console.log('WEB_READY pid='+process.pid+' child='+child.pid);let closing=false;
for(const s of ['SIGINT','SIGTERM']) process.on(s,()=>{console.log('WEB_SIGNAL '+s);if(closing)return;closing=true;child.kill('SIGTERM');child.on('exit',()=>{console.log('WEB_CLEANED');process.exit(0)})});
setInterval(()=>{},1000);
''')
 return root

def scan(root):
 rows=[]
 for p in pathlib.Path('/proc').iterdir():
  if not p.name.isdecimal():continue
  try:
   cwd=os.readlink(p/'cwd')
   if cwd!=str(root) and not cwd.startswith(str(root)+'/'):continue
   raw=(p/'stat').read_text();s=raw.rsplit(')',1)[1].split();args=(p/'cmdline').read_bytes().split(b'\0')
   if s[0]!='Z':rows.append((int(p.name),int(s[1]),int(s[2]),int(s[19]),args))
  except (OSError,IndexError):pass
 return rows

def drain(fd):
 out=b''
 try:
  while select.select([fd],[],[],0)[0]:
   data=os.read(fd,65536)
   if not data:break
   out+=data
 except OSError:pass
 return out

def cleanup(root,known):
 for row in scan(root):known[(row[0],row[3])]=row
 for (pid,start),row in list(known.items()):
  try:
   s=(pathlib.Path('/proc')/str(pid)/'stat').read_text().rsplit(')',1)[1].split()
   if int(s[19])==start and s[0]!='Z':os.kill(pid,signal.SIGKILL)
  except (OSError,IndexError):pass
 until=time.monotonic()+4
 while time.monotonic()<until:
  try:
   while os.waitpid(-1,os.WNOHANG)[0]:pass
  except ChildProcessError:pass
  if not scan(root):break
  time.sleep(.1)
 print('FINAL_REMAINING',[(r[0],r[1],r[2]) for r in scan(root)],flush=True)
 shutil.rmtree(root,ignore_errors=True)

def run(mode,delay):
 root=fixture(delay);known={};fd=None;proc=None;shell=None;out=b''
 print('\nCASE',mode,'delay',delay,flush=True)
 try:
  if mode=='tty':
   shell,fd=pty.fork()
   if shell==0:
    os.chdir(root);os.execvp('bash',['bash','--noprofile','--norc','-i'])
   os.write(fd,b"pnpm dev; printf '\\nMANAGER_EXIT=%s\\n' \"$?\"\n")
  else:
   proc=subprocess.Popen(['pnpm','dev'],cwd=root,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,start_new_session=True)
   fd=proc.stdout.fileno()
  start=time.monotonic()
  while time.monotonic()-start<25:
   out+=drain(fd)
   for row in scan(root):known[(row[0],row[3])]=row
   if b'API_READY' in out and b'WEB_READY' in out:break
   time.sleep(.1)
  else: raise AssertionError('NOT_READY '+out.decode(errors='replace')[-5000:])
  print('READY',[(r[0],r[1],r[2],b' '.join(r[4])[:120]) for r in scan(root)],flush=True)
  if mode=='tty':
   os.write(fd,b'\x03')
   time.sleep(.1)
   os.write(fd,b'\x03')
  elif mode=='pnpm_term':os.kill(proc.pid,signal.SIGTERM)
  elif mode=='controller_kill':
   r=[r for r in scan(root) if b'--controller' in r[4]]
   if len(r)!=1:raise RuntimeError('controller not unique')
   os.kill(r[0][0],signal.SIGKILL)
  elif mode=='worker_kill':
   r=[r for r in scan(root) if b'--worker' in r[4]]
   if len(r)!=1:raise RuntimeError('worker not unique')
   os.kill(r[0][0],signal.SIGKILL)
  t=time.monotonic()
  while time.monotonic()-t<delay/1000+8:
   out+=drain(fd)
   for row in scan(root):known[(row[0],row[3])]=row
   remaining=scan(root)
   if mode=='tty':
    complete=b'MANAGER_EXIT=0' in out and all(r[0]==shell for r in remaining)
   else:
    complete=proc.poll() is not None and not remaining
   if b'API_CLEANED' in out and complete:break
   time.sleep(.1)
  elapsed=time.monotonic()-t
  live=[r for r in scan(root) if mode!='tty' or r[0]!=shell]
  detail=out.decode(errors='replace')[-6500:]
  assert b'API_CLEANED' in out, detail
  assert not live, (live, detail)
  assert elapsed >= delay/1000-.4, (elapsed, detail)
  if mode=='tty':
   assert b'MANAGER_EXIT=0' in out and b'ERR_PNPM' not in out, detail
  elif mode=='pnpm_term':
   assert proc.poll()==0, detail
  else:
   assert proc.poll() not in (None,0), detail
  print('PASS',mode,round(elapsed,2),flush=True)
 finally:
  cleanup(root,known)
  if fd is not None and mode=='tty':os.close(fd)

def read_until(fd, text, output, timeout=20):
 end=time.monotonic()+timeout
 while time.monotonic()<end:
  output+=drain(fd)
  if text.encode() in output:return output
  time.sleep(.1)
 raise AssertionError('missing '+text+': '+output.decode(errors='replace')[-3000:])

def hot_reload():
 root=fixture(200);known={};proc=None
 try:
  (root/'packages/shared/src').mkdir(exist_ok=True);(root/'packages/core/config').mkdir(exist_ok=True)
  helper=root/'packages/shared/src/helper.ts';helper.write_text("export const value='v1'\n")
  policy=root/'packages/core/config/policy.yaml';policy.write_text('policy-v1\n')
  (root/'apps/api/src/server.ts').write_text('''import {value} from '../../../packages/shared/src/helper.ts';
import {readFileSync} from 'node:fs';
const policy=readFileSync(new URL('../../../packages/core/config/policy.yaml',import.meta.url),'utf8').trim();
console.log('API_VERSION '+value+' '+policy);
let stopping=false;process.on('SIGTERM',()=>{if(stopping)return;stopping=true;setTimeout(()=>process.exit(0),200)});
setInterval(()=>{},1000);
''')
  proc=subprocess.Popen(['pnpm','dev'],cwd=root,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,start_new_session=True)
  fd=proc.stdout.fileno()
  out=read_until(fd,'API_VERSION v1 policy-v1',b'')
  helper.write_text("export const value='v2'\n")
  out=read_until(fd,'API_VERSION v2 policy-v1',out)
  policy.write_text('policy-v2\n')
  out=read_until(fd,'API_VERSION v2 policy-v2',out)
  os.kill(proc.pid,signal.SIGTERM)
  proc.wait(timeout=15);out+=drain(fd)
  assert proc.returncode==0, out.decode(errors='replace')[-3000:]
  assert not scan(root), scan(root)
  print('PASS hot_reload',flush=True)
 finally:cleanup(root,known)

def fatal():
 root=fixture(100);known={}
 try:
  (root/'apps/api/src/server.ts').write_text("console.error('EXPECTED_FATAL');process.exit(7);\n")
  proc=subprocess.Popen(['pnpm','dev'],cwd=root,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,start_new_session=True)
  out,_=proc.communicate(timeout=20)
  assert proc.returncode!=0 and b'EXPECTED_FATAL' in out, out.decode(errors='replace')[-3000:]
  assert not scan(root), scan(root)
  print('PASS fatal',flush=True)
 finally:cleanup(root,known)

def detached_child():
 root=fixture(100);known={}
 try:
  (root/'apps/web/detached-worker.cjs').write_text("setTimeout(()=>require('node:fs').writeFileSync('WEB_FORK_DONE','yes'),1500)")
  (root/'apps/web/node_modules/next/dist/bin/next').write_text('''const {spawn,fork}=require('node:child_process');
console.log('WEB_READY');
process.on('SIGTERM',()=>{
 const code="setTimeout(()=>{require('node:fs').writeFileSync('WEB_DETACHED_DONE','yes')},1500)";
 spawn(process.execPath,['-e',code],{detached:true,stdio:'ignore'}).unref();
 fork('./detached-worker.cjs',undefined,{detached:true,stdio:'ignore'}).unref();
 process.exit(0);
});
setInterval(()=>{},1000);
''')
  proc=subprocess.Popen(['pnpm','dev'],cwd=root,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,start_new_session=True)
  out=read_until(proc.stdout.fileno(),'API_READY',b'')
  out=read_until(proc.stdout.fileno(),'WEB_READY',out)
  os.kill(proc.pid,signal.SIGTERM)
  proc.wait(timeout=15)
  out+=drain(proc.stdout.fileno())
  assert proc.returncode==0, out.decode(errors='replace')[-3000:]
  assert (root/'apps/web/WEB_DETACHED_DONE').exists(), 'manager returned before detached child finished'
  assert (root/'apps/web/WEB_FORK_DONE').exists(), 'manager returned before detached fork finished'
  assert not scan(root), scan(root)
  print('PASS detached_child',flush=True)
 finally:cleanup(root,known)

def timeout():
 root=fixture(100);known={}
 try:
  manager=root/'scripts/dev-manager.mjs'
  source=manager.read_text()
  assert 'const shutdownTimeoutMs = 50_000;' in source
  manager.write_text(source.replace('const shutdownTimeoutMs = 50_000;', 'const shutdownTimeoutMs = 2_000;'))
  (root/'apps/web/node_modules/next/dist/bin/next').write_text('''console.log('WEB_READY');
process.on('SIGTERM',()=>{});setInterval(()=>{},1000);
''')
  proc=subprocess.Popen(['pnpm','dev'],cwd=root,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,start_new_session=True)
  out=read_until(proc.stdout.fileno(),'API_READY',b'')
  out=read_until(proc.stdout.fileno(),'WEB_READY',out)
  os.kill(proc.pid,signal.SIGTERM)
  proc.wait(timeout=15)
  out+=drain(proc.stdout.fileno())
  assert proc.returncode!=0, out.decode(errors='replace')[-3000:]
  assert '强制终止'.encode() in out, out.decode(errors='replace')[-3000:]
  assert not scan(root), scan(root)
  print('PASS timeout',flush=True)
 finally:cleanup(root,known)

def app_mode(name):
 root=fixture(200);known={}
 try:
  proc=subprocess.Popen(['pnpm','--filter',f'nm-{name}-probe','dev'],cwd=root,stdout=subprocess.PIPE,
   stderr=subprocess.STDOUT,start_new_session=True)
  out=read_until(proc.stdout.fileno(),'API_READY' if name=='api' else 'WEB_READY',b'')
  time.sleep(.3);out+=drain(proc.stdout.fileno())
  assert (b'WEB_READY' if name=='api' else b'API_READY') not in out, out.decode(errors='replace')[-3000:]
  os.kill(proc.pid,signal.SIGTERM)
  end=time.monotonic()+15
  while time.monotonic()<end:
   out+=drain(proc.stdout.fileno())
   if proc.poll() is not None and not scan(root):break
   time.sleep(.1)
  else:raise AssertionError('filtered entry left processes: '+repr(scan(root)))
  if name=='api':assert b'API_CLEANED' in out, out.decode(errors='replace')[-3000:]
  print('PASS '+name+'_only',flush=True)
 finally:cleanup(root,known)

def close_failure():
 root=fixture(100);known={}
 try:
  (root/'apps/api/src/server.ts').write_text('''console.log('API_READY');
process.on('SIGTERM',()=>process.exit(7));setInterval(()=>{},1000);
''')
  proc=subprocess.Popen(['pnpm','dev'],cwd=root,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,start_new_session=True)
  out=read_until(proc.stdout.fileno(),'API_READY',b'')
  out=read_until(proc.stdout.fileno(),'WEB_READY',out)
  os.kill(proc.pid,signal.SIGTERM)
  proc.wait(timeout=15)
  out+=drain(proc.stdout.fileno())
  assert proc.returncode!=0 and '关闭失败'.encode() in out, out.decode(errors='replace')[-3000:]
  assert not scan(root), scan(root)
  print('PASS close_failure',flush=True)
 finally:cleanup(root,known)

if __name__=='__main__':
 mode=sys.argv[1]
 if mode=='hot_reload':hot_reload()
 elif mode=='fatal':fatal()
 elif mode=='detached_child':detached_child()
 elif mode=='timeout':timeout()
 elif mode=='api_only':app_mode('api')
 elif mode=='web_only':app_mode('web')
 elif mode=='close_failure':close_failure()
 else:run(mode,7000 if mode=='tty' else 1500)
