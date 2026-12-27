# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：对开发进程的信号、父子关系与最终回收做 Linux 黑盒验证。

import ctypes, json, os, pathlib, pty, select, shutil, signal, subprocess, sys, tempfile, time
from http.client import HTTPConnection

repo=pathlib.Path(__file__).resolve().parents[2]
ctypes.CDLL(None).prctl(36,1,0,0,0)

def interrupted(_signal, _frame):
 raise SystemExit('probe interrupted')

signal.signal(signal.SIGTERM, interrupted)

def fixture(delay: int, parent: pathlib.Path | None = None) -> pathlib.Path:
 root=pathlib.Path(tempfile.mkdtemp(prefix='nm-manager #?-', dir=parent))
 for d in ['scripts','apps/api/src','apps/web/node_modules/next/dist/bin','packages/core/src','packages/core/config','packages/shared/src','packages/llm/src']:(root/d).mkdir(parents=True,exist_ok=True)
 for f in ['dev.sh','dev-manager.mjs','api-watch.mjs']:shutil.copyfile(repo/'scripts'/f,root/'scripts'/f)
 (root/'scripts/lib').mkdir()
 for f in ['process-group.mjs','next-options.mjs','managed-next.mjs']:
  shutil.copyfile(repo/'scripts/lib'/f,root/'scripts/lib'/f)
 (root/'node_modules').symlink_to(repo/'node_modules',target_is_directory=True)
 (root/'apps/api/node_modules').symlink_to(repo/'apps/api/node_modules',target_is_directory=True)
 (root/'package.json').write_text(json.dumps({'private':True,'type':'module','scripts':{'dev':'exec bash scripts/dev.sh'}}))
 (root/'apps/web/node_modules/next/package.json').write_text('{"type":"commonjs"}')
 (root/'pnpm-workspace.yaml').write_text("packages:\n  - 'apps/*'\n")
 for name in ['api','web']:
  (root/f'apps/{name}/package.json').write_text(json.dumps({'name':f'nm-{name}-probe','private':True,'type':'module',
   'scripts':{'dev':f'exec bash ../../scripts/dev.sh {name}'}}))
 (root/'apps/api/src/server.ts').write_text('''import {writeFileSync} from 'node:fs';
console.log('API_READY pid='+process.pid);let closing=false;
for(const s of ['SIGINT','SIGTERM']) process.on(s,()=>{console.log('API_SIGNAL '+s);if(closing)return;closing=true;setTimeout(()=>{writeFileSync('API_CLEANED','yes');console.log('API_CLEANED');process.exit(0)},DELAY)});
setInterval(()=>{},1000);
'''.replace('DELAY',str(delay)))
 (root/'apps/web/node_modules/next/dist/bin/next').write_text('''const {spawn}=require('node:child_process');
const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});
// 整组接收 SIGTERM 时，子进程有可能先于 Web 的信号处理器退出。
const exited=new Promise(resolve=>child.once('exit',resolve));
let closing=false;
for(const s of ['SIGINT','SIGTERM']) process.on(s,async()=>{
  console.log('WEB_SIGNAL '+s);
  if(closing)return;
  closing=true;
  if(child.exitCode===null && child.signalCode===null)child.kill('SIGTERM');
  await exited;
  console.log('WEB_CLEANED');
  process.exit(0);
});
console.log('WEB_READY pid='+process.pid+' child='+child.pid);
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
  if mode=='background':
   shell,fd=pty.fork()
   if shell==0:
    os.chdir(root);os.execvp('bash',['bash','--noprofile','--norc','-i'])
   os.write(fd,b"pnpm dev &\n")
   out=read_until(fd,'API_READY',out)
   out=read_until(fd,'WEB_READY',out)
   assert os.tcgetpgrp(fd)==os.getpgid(shell), 'background job took the terminal'
   os.write(fd,b"echo SHELL_$((20+22))\n")
   out=read_until(fd,'SHELL_42',out)
   os.write(fd,b"kill -TERM \"$!\"; wait \"$!\"; printf 'BG_EXIT=%s\\n' \"$?\"\n")
   read_until(fd,'BG_EXIT=0',out)
   assert all(row[0]==shell for row in scan(root)),scan(root)
   print('PASS background',flush=True)
   return
  if mode.startswith('tty'):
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
  elif mode.startswith('tty_'):
   if mode=='tty_term':
    target=next(row[0] for row in scan(root) if row[1]==shell)
   else:
    flag=b'--terminal-job' if mode=='tty_job_kill' else b'--controller'
    target=next(row[0] for row in scan(root) if flag in row[4])
   started=time.monotonic()
   os.kill(target,signal.SIGTERM if mode=='tty_term' else signal.SIGKILL)
   out=read_until(fd,'MANAGER_EXIT=0' if mode=='tty_term' else 'MANAGER_EXIT=137',out,timeout=10)
   assert b'API_CLEANED' in out and b'WEB_CLEANED' in out, out.decode(errors='replace')[-3000:]
   assert time.monotonic()-started >= delay/1000-.1
   assert all(row[0]==shell for row in scan(root)), scan(root)
   print('PASS',mode,flush=True)
   return
  elif mode=='pnpm_term':os.kill(proc.pid,signal.SIGTERM)
  elif mode=='controller_kill':
   r=[r for r in scan(root) if b'--controller' in r[4]]
   if len(r)!=1:raise RuntimeError('controller not unique')
   os.kill(r[0][0],signal.SIGKILL)
   # 在 pnpm 返回的瞬间检查，不能额外等日志 EOF 或替它等待孤儿收尾。
   assert proc.wait(timeout=15) == 137
   assert (root/'apps/api/API_CLEANED').is_file() and not scan(root), scan(root)
   print('PASS controller_kill',flush=True)
   return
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
  if fd is not None and (mode.startswith('tty') or mode=='background'):os.close(fd)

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
if(value==='slow'){console.log('API_LOADING');await new Promise(resolve=>setTimeout(resolve,5000));}
console.log('API_VERSION '+value+' '+policy);
process.send?.({type:'api-listening'});
let stopping=false;process.on('SIGTERM',()=>{if(stopping)return;stopping=true;console.log('API_RELOADING');setTimeout(()=>process.exit(0),1300)});
setInterval(()=>{},1000);
''')
  proc=subprocess.Popen(['pnpm','dev'],cwd=root,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,start_new_session=True)
  fd=proc.stdout.fileno()
  out=read_until(fd,'API_VERSION v1 policy-v1',b'')
  helper.write_text("export const value='v2'\n")
  out=read_until(fd,'API_RELOADING',out)
  policy.write_text('policy-v2\n')
  out=read_until(fd,'API_VERSION v2 policy-v2',out)
  helper.write_text('export const value = ;\n')
  out=read_until(fd,'API 热重载启动失败',out)
  helper.write_text("export const value='fixed'\n")
  out=read_until(fd,'API_VERSION fixed policy-v2',out)
  helper.write_text("export const value='slow'\n")
  out=read_until(fd,'API_LOADING',out)
  helper.write_text("export const value='latest'\n")
  out=read_until(fd,'API_VERSION latest policy-v2',out)
  os.kill(proc.pid,signal.SIGTERM)
  proc.wait(timeout=15);out+=drain(fd)
  assert out.count(b'API_VERSION ')==4 and out.count(b'WEB_READY')==1, out.decode(errors='replace')[-3000:]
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

def suspend_job(mode: str) -> None:
    kill_worker = mode in ('suspend_worker_kill', 'suspend_worker_kill_child_first')
    root = fixture(100)
    fd = None
    try:
        manager = root / 'scripts/dev-manager.mjs'
        manager.write_text(manager.read_text().replace('const heartbeatTimeoutMs = 15_000;', 'const heartbeatTimeoutMs = 2_500;'))
        if kill_worker:
            manager.write_text(manager.read_text().replace('const shutdownTimeoutMs = 50_000;', 'const shutdownTimeoutMs = 2_500;'))
        shell, fd = pty.fork()
        if shell == 0:
            os.chdir(root)
            os.execvp('bash', ['bash', '--noprofile', '--norc', '-i'])
        redirected = mode.startswith('suspend_redirected')
        if redirected:
            log = root / 'dev.log'
            log.touch()
            command = b'pnpm dev >dev.log\n' if mode == 'suspend_redirected_stdout' else b'pnpm dev </dev/null >dev.log 2>&1\n'
            os.write(fd, command)
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                data = log.read_bytes()
                if b'WEB_READY' in data and b'API_READY' in data:
                    break
                time.sleep(.1)
            else:
                raise AssertionError(log.read_text())
            out = b''
        else:
            os.write(fd, b'pnpm dev\n')
            out = read_until(fd, 'WEB_READY', b'')
            out = read_until(fd, 'API_READY', out)
        launcher_group = os.getpgid(next(r[0] for r in scan(root) if r[1] == shell))
        worker = next(r for r in scan(root) if b'--worker' in r[4])
        members = [r[0] for r in scan(root) if r[2] == worker[2] and r[0] != worker[0]]
        assert len(members) >= 4  # API watcher, API, Web and its child
        if mode == 'suspend_worker_kill_child_first':
            # 固定组信号的另一种顺序。Web 处理关闭前，子进程已经退出并被 Web 回收。
            group = [row for row in scan(root) if row[2] == worker[2]]
            web = next(row[0] for row in group if any(arg.endswith(b'/next/dist/bin/next') for arg in row[4]))
            child = next(row[0] for row in group if row[1] == web)
            os.kill(child, signal.SIGTERM)
            proc_dir = pathlib.Path('/proc') / str(child)
            deadline = time.monotonic() + 3
            while proc_dir.exists() and time.monotonic() < deadline:
                time.sleep(.02)
            assert not proc_dir.exists(), 'Web 未回收先退出的子进程'
            members.remove(child)
        def suspended(pid):
            return (pathlib.Path('/proc') / str(pid) / 'stat').read_text().rsplit(')', 1)[1].split()[0] == 'T'
        foreground_job = os.tcgetpgrp(fd)
        os.write(fd, b'\x1a')
        out = read_until(fd, 'Stopped', out)
        assert os.tcgetpgrp(fd) == os.getpgid(shell)
        time.sleep(3)
        assert all(suspended(pid) for pid in members), (
            f'foreground={foreground_job}, child groups={[(pid, os.getpgid(pid), suspended(pid)) for pid in members]}, '
            f'output={log.read_text()[-1500:] if redirected else out[-1500:]}'
        )
        def resume_in_background():
            os.write(fd, b'bg\n')
            deadline = time.monotonic() + 5
            while any(suspended(pid) for pid in members) and time.monotonic() < deadline:
                time.sleep(.02)
            assert not any(suspended(pid) for pid in members)
            assert os.tcgetpgrp(fd) == os.getpgid(shell)
        if mode in ('suspend_bg_fg', 'suspend_redirected'):
            resume_in_background()
            os.write(fd, b'fg\n')
            deadline = time.monotonic() + 5
            while os.tcgetpgrp(fd) == os.getpgid(shell) and time.monotonic() < deadline:
                time.sleep(.02)
            assert os.tcgetpgrp(fd) != os.getpgid(shell)
            os.write(fd, b'\x1a')
            out = read_until(fd, 'Stopped', b'')
            deadline = time.monotonic() + 3
            job_shells = [r[0] for r in scan(root) if b'--terminal-job' in r[4]]
            expected_stops = [*members, *job_shells]
            while not all(suspended(pid) for pid in expected_stops) and time.monotonic() < deadline:
                time.sleep(.02)
            assert all(suspended(pid) for pid in members), 'services still running after bg -> fg -> Ctrl+Z'
            assert all(suspended(pid) for pid in job_shells)
            resume_in_background()
        if kill_worker:
            # 不用 fg 帮忙恢复业务子树，监督者失效后必须由控制器独立完成清理。
            os.kill(worker[0], signal.SIGKILL)
            deadline = time.monotonic() + 8
            while any(r[2] == worker[2] for r in scan(root)) and time.monotonic() < deadline:
                time.sleep(.05)
            out += drain(fd)
            assert (root / 'apps/api/API_CLEANED').is_file(), out[-1500:]
            assert b'WEB_SIGNAL SIGTERM' in out, out[-1500:]
            assert b'WEB_CLEANED' in out and not any(r[2] == worker[2] for r in scan(root)), out[-1500:]
            os.write(fd, b"fg; printf 'RESUMED_EXIT=%s\\n' \"$?\"\n")
            read_until(fd, 'RESUMED_EXIT=1', out)
        elif mode.endswith('_kill'):
            os.kill(launcher_group, signal.SIGKILL)
            deadline = time.monotonic() + 10
            while any(r[0] != shell for r in scan(root)) and time.monotonic() < deadline:
                time.sleep(.1)
        else:
            os.write(fd, b"fg; printf 'RESUMED_EXIT=%s\\n' \"$?\"\n")
            # Bash 先将终端交给 pnpm，再由终端包装层交还控制器。Ctrl+C 必须到达恢复后的前台组。
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                stopped = [pid for pid in members if suspended(pid)]
                if not stopped and os.tcgetpgrp(fd) == foreground_job:
                    break
                time.sleep(.05)
            else:
                raise AssertionError(f'fg did not complete: stopped={stopped}, foreground={os.tcgetpgrp(fd)}, expected={foreground_job}')
            os.write(fd, b'\x03')
            read_until(fd, 'RESUMED_EXIT=0', out)
        assert all(r[0] == shell for r in scan(root))
        print('PASS', mode, flush=True)
    finally:
        cleanup(root, {})
        if fd is not None:
            os.close(fd)

def worker_kill_without_ps():
    root = fixture(100)
    try:
        manager = root / 'scripts/dev-manager.mjs'
        manager.write_text(manager.read_text().replace('const shutdownTimeoutMs = 50_000;', 'const shutdownTimeoutMs = 1_500;'))
        tools = root / 'bin'
        tools.mkdir()
        ps = tools / 'ps'
        ps.write_text('#!/bin/sh\necho ps-probe-unavailable >&2\nexit 71\n')
        ps.chmod(0o755)
        (root / 'apps/api/src/server.ts').write_text(
            "process.on('SIGTERM', () => {}); console.log('API_READY'); setInterval(() => {}, 1000);"
        )
        env = {**os.environ, 'PATH': str(tools) + os.pathsep + os.environ['PATH']}
        proc = subprocess.Popen(['pnpm', 'dev'], cwd=root, env=env, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, start_new_session=True)
        out = read_until(proc.stdout.fileno(), 'API_READY', b'')
        out = read_until(proc.stdout.fileno(), 'WEB_READY', out)
        worker = next(r for r in scan(root) if b'--worker' in r[4])
        os.kill(worker[0], signal.SIGKILL)
        # 本夹具是 subreaper，模拟 init 回收脱离监督者的后代；只等待本次服务组。
        deadline = time.monotonic() + 12
        while proc.poll() is None and time.monotonic() < deadline:
            try:
                while os.waitpid(-worker[2], os.WNOHANG)[0]:
                    pass
            except ChildProcessError:
                pass
            time.sleep(.05)
        proc.wait(timeout=1)
        out += drain(proc.stdout.fileno())
        assert proc.returncode != 0, out
        assert not scan(root), f'launcher returned before cleanup: {scan(root)}'
        assert '强制终止'.encode() in out, out
        try:
            os.killpg(worker[2], 0)
        except ProcessLookupError:
            pass
        else:
            raise AssertionError('launcher returned while its service group still exists')
        print('PASS worker_kill_without_ps', flush=True)
    finally:
        cleanup(root, {})

def wall_clock():
    root = fixture(100)
    try:
        # 两端的定时器照常工作，只把第一轮心跳观察到的实时时间向前拨一分钟。
        preload = root / 'clock.mjs'
        preload.write_text("const now = Date.now; const start = performance.now(); Date.now = () => now() + (performance.now() - start > 800 ? 60000 : 0);")
        proc = subprocess.Popen(['pnpm', 'dev'], cwd=root, env={**os.environ, 'NODE_OPTIONS': '--import ' + preload.as_uri()},
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
        out = read_until(proc.stdout.fileno(), 'API_READY', b'')
        time.sleep(2.5)
        assert proc.poll() is None
        proc.terminate()
        proc.wait(timeout=15)
        assert proc.returncode == 0, out + drain(proc.stdout.fileno())
        assert not scan(root)
        print('PASS wall_clock', flush=True)
    finally:
        cleanup(root, {})

def offline_recovery():
    # 自建临时会话和停机的回环测试目标。即使数据库清理报错，两层进程也必须先退出。
    root = fixture(100)
    try:
        runner = repo / 'scripts/test-db-runner.ts'
        source = """const {spawn, fork} = require('node:child_process');
const leaf = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});process.send('ready');setInterval(()=>{},1000)"],
  {stdio:['ignore','inherit','inherit','ipc']});
process.on('SIGTERM',()=>{});
leaf.once('message', () => {
  const recovery = fork(process.argv[1], ['--recover', require('node:crypto').randomBytes(12).toString('hex'),
    '123', '10', 'database', String(process.pid)], {execArgv:['--experimental-transform-types'],detached:true,
    stdio:['ignore','inherit','inherit','ipc']});
  recovery.on('message', () => {});
});"""
        url = 'postgresql://fixture@127.0.0.1:1/fixture'
        env = {**os.environ, 'DATABASE_URL': url, 'APP_DATABASE_URL': url, 'SYSTEM_DATABASE_URL': url,
               'POSTGRES_DB': 'fixture', 'POSTGRES_USER': 'fixture', 'GITEA_ADMIN_TOKEN': ''}
        result = subprocess.run(['node', '-e', source, str(runner)], cwd=root, env=env,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True, timeout=15)
        assert result.returncode == -signal.SIGKILL, result.stdout
        assert '测试资源清理失败'.encode() in result.stdout, result.stdout
        assert not scan(root), scan(root)
        print('PASS offline_recovery', flush=True)
    finally:
        cleanup(root, {})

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

def listen_hosts() -> None:
    parent = repo / '.vitest/next-apps'
    parent.mkdir(parents=True, exist_ok=True)
    root = fixture(0, parent)
    try:
        api = root / 'apps/api/src'
        for relative in ['server.ts', 'start-server.ts', 'config/env.ts', 'lib/logger.ts']:
            (api / relative).parent.mkdir(exist_ok=True)
            shutil.copyfile(repo / 'apps/api/src' / relative, api / relative)
        (api / 'app.ts').write_text("""
import { stopped } from './container.ts';
export function createApp() {
  return {fetch: async () => {
    console.log('HTTP_HELD');
    let timeout;
    try {
      const late = new Promise(resolve => { timeout = setTimeout(() => resolve('late'), 5000); });
      return new Response(await Promise.race([stopped, late]));
    } finally { clearTimeout(timeout); }
  }};
}
""")
        (api / 'container.ts').write_text("""
const service = {close: async () => {}};
const writing = Promise.withResolvers();
const reading = Promise.withResolvers();
export const stopped = Promise.all([writing.promise, reading.promise]).then(() => 'cancelled');
const writingCoordinator = {close: async () => { writing.resolve(); }};
const cliService = {closeContextReads: async () => { reading.resolve(); }};
export async function buildContainer() { return {close: service.close, autoReviewCoordinator: service,
  writingCoordinator, cliService, writerGenerationService: service, reviewerService: service, directorSideService: service, directorService: service}; }
""")
        web = root / 'apps/web'
        shutil.rmtree(web / 'node_modules')
        (web / 'node_modules').symlink_to(repo / 'apps/web/node_modules', target_is_directory=True)
        (web / 'app').mkdir()
        (web / 'app/page.js').write_text('export default function Page() { return null }')
        (web / 'app/layout.js').write_text('export default function Layout({children}) { return <html><body>{children}</body></html> }')
        (web / 'next.config.mjs').write_text('export default {turbopack: {root: ' + json.dumps(str(repo)) + '}}')
        # 只替换端口，保留真实 Next / Hono 选择的地址并从监听 socket 读回。
        script = root / 'observe-bind.cjs'
        script.write_text("""
const { Server } = require('node:net');
if (process.argv[1]?.endsWith('/next/dist/bin/next') && process.send) {
  const send = process.send;
  process.send = function(message, ...args) {
    if (message?.type === 'dev-service-ready') console.log('NEXT_REPORTED_READY');
    return send.call(this, message, ...args);
  };
}
const listen = Server.prototype.listen;
Server.prototype.listen = function(port, ...args) {
  if (port === 3000 || port === 3002) {
    const requested = port;
    this.once('listening', () => {
      console.log('BOUND_' + requested + '=' + this.address().address);
      if (requested === 3002) console.log('API_PORT=' + this.address().port);
    });
    port = 0;
  }
  return listen.call(this, port, ...args);
};
""")
        env = {**os.environ, 'NODE_ENV': 'development', 'PORT': '3002', 'NEXT_TELEMETRY_DISABLED': '1',
               'AUTH_DEV_CREDENTIALS_ENABLED': 'true', 'DEV_AUTH_EMAIL': 'fixture@example.test',
               'DEV_AUTH_PASSWORD': 'fixture', 'NODE_OPTIONS': '--require ' + json.dumps(str(script))}
        proc = subprocess.Popen(['pnpm', 'dev'], cwd=root, env=env, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, start_new_session=True)
        out = read_until(proc.stdout.fileno(), 'BOUND_3002=', b'')
        out = read_until(proc.stdout.fileno(), 'BOUND_3000=', out)
        out = read_until(proc.stdout.fileno(), 'NEXT_REPORTED_READY', out)
        # 保持 HTTP 在途。只有收信号后同时取消候选写作和 CLI 取材，才能在排空前交回成功响应。
        port = int(out.split(b'API_PORT=')[1].splitlines()[0])
        client = HTTPConnection('127.0.0.1', port, timeout=10)
        try:
            client.request('GET', '/held')
            out = read_until(proc.stdout.fileno(), 'HTTP_HELD', out)
            proc.terminate()
            with client.getresponse() as response:
                result = response.read()
        finally:
            client.close()
        proc.wait(timeout=20)
        assert result == b'cancelled', result
        addresses = {line for line in out.splitlines() if line.startswith(b'BOUND_')}
        assert addresses == {b'BOUND_3002=127.0.0.1', b'BOUND_3000=127.0.0.1'}, out
        assert proc.returncode == 0 and not scan(root), scan(root)
        print('PASS listen_hosts', flush=True)
    finally:
        cleanup(root, {})

def app_mode(name):
 root=fixture(200);known={}
 try:
  extra=['--hostname','127.0.0.2','--port','4500'] if name=='web' else []
  if extra:
   cli=root/'apps/web/node_modules/next/dist/bin/next'
   cli.write_text("console.log('WEB_ARGS '+process.argv.slice(2).join(' '));\n"+cli.read_text())
  proc=subprocess.Popen(['pnpm','--filter',f'nm-{name}-probe','dev',*extra],cwd=root,stdout=subprocess.PIPE,
   stderr=subprocess.STDOUT,start_new_session=True)
  out=read_until(proc.stdout.fileno(),'API_READY' if name=='api' else 'WEB_READY',b'')
  time.sleep(.3);out+=drain(proc.stdout.fileno())
  assert (b'WEB_READY' if name=='api' else b'API_READY') not in out, out.decode(errors='replace')[-3000:]
  if extra:assert b'--hostname 127.0.0.2 --port 4500\n' in out,out.decode(errors='replace')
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

def web_termination(mode: str) -> None:
    root = fixture(0)
    try:
        web = root / 'apps/web'
        cli = web / 'node_modules/next/dist/bin/next'
        env = os.environ.copy()
        if mode == 'ready_web_term':
            # 模拟 Next CLI fork 的服务报告就绪，但 CLI 随后丢失自己的关闭处理器。
            (web / 'server.cjs').write_text("process.send({nextServerReady:true}); setInterval(()=>{},1000);")
            cli.write_text("""
const child=require('node:child_process').fork('./server.cjs', [], {env:{...process.env, NEXT_PRIVATE_WORKER:'1'}});
child.on('message', () => console.log('WEB_STAGE'));
process.on('SIGTERM', () => {
  child.kill('SIGTERM'); process.removeAllListeners('SIGTERM'); process.kill(process.pid,'SIGTERM');
});
""")
        else:
            cli.unlink()
            cli.symlink_to(repo / 'apps/web/node_modules/next/dist/bin/next')
            # 固定在真实 CLI 已 exec、尚未安装处理器的窗口。
            preload = root / 'cold.cjs'
            preload.write_text("""
if (process.argv[1]?.endsWith('/next/dist/bin/next')) {
  require('node:fs').writeSync(1,'WEB_STAGE\\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);
}
""")
            env['NODE_OPTIONS'] = env.get('NODE_OPTIONS', '') + ' --require ' + json.dumps(str(preload))
        proc = subprocess.Popen(['pnpm', '--filter', 'nm-web-probe', 'dev'], cwd=root, env=env,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
        out = read_until(proc.stdout.fileno(), 'WEB_STAGE', b'')
        if mode == 'unexpected_web_term':
            pid = next(row[0] for row in scan(root) if os.fsencode(cli) in row[4])
            os.kill(pid, signal.SIGTERM)
        else:
            proc.terminate()
        status = proc.wait(timeout=15)
        out += drain(proc.stdout.fileno())
        assert status == (0 if mode == 'cold_web_cancel' else 1), (status, out)
        assert not scan(root), scan(root)
        print('PASS', mode, flush=True)
    finally:
        cleanup(root, {})

def runtime_shutdown(mode: str) -> None:
    root = fixture(100)
    try:
        script = (repo / 'scripts/runtime-dev-check.mjs').read_text().replace('50_000', '400')
        (root / 'scripts/runtime-dev-check.mjs').write_text(script)
        for module in ('test-directories.mjs', 'cli-input-mode.mjs'):
            shutil.copyfile(repo / 'scripts/lib' / module, root / 'scripts/lib' / module)
        (root / 'scripts/runtime-check.mjs').write_text("console.log('PROBE_DONE')")
        web = root / 'apps/web'
        for name in ['app', 'src', '.next/dev/types']:
            (web / name).mkdir(parents=True, exist_ok=True)
        for name in ['instrumentation-client.ts', 'next.config.ts', 'tsconfig.json']:
            (web / name).write_text('{}')
        types = web / '.next/dev/types/routes.d.ts'
        types.write_text('export {};')
        declaration = 'import "./.next/dev/types/routes.d.ts";'
        (web / 'next-env.d.ts').write_text(declaration)
        api_shutdown = "" if mode == 'runtime_api_signal' else "process.on('SIGTERM', () => process.exit(0));"
        (root / 'scripts/runtime-api.ts').write_text(
            "import { createServer } from 'node:http';\n"
            "const server = createServer((req, res) => res.end(JSON.stringify({ok:true, service:'narrative-maestro-api'})));"
            "server.listen(0, '127.0.0.1', () => process.send({type:'api-listening', port:server.address().port}));"
            + api_shutdown
        )
        handlers = {
            'runtime_timeout': '() => {}',
            'runtime_signal': "() => process.kill(process.pid, 'SIGKILL')",
            'runtime_ok': '() => process.exit(0)',
            'runtime_api_signal': '() => process.exit(0)'
        }
        (root / 'apps/web/node_modules/next/dist/bin/next').write_text(
            """const {createServer} = require('node:http');
const fs = require('node:fs');
fs.writeFileSync('next-env.d.ts', 'generated in test');
const server = createServer((req,res) => res.end(req.url === '/nm-runtime-owner.txt' ? fs.readFileSync('public/nm-runtime-owner.txt') : 'ok'));
const clean = require(process.env.NM_PROBE_NEXT_CLEAN).recursiveDeleteSyncWithAsyncRetries;
clean(process.env.NM_PROBE_WEB_DIST, new Set(['cache','dev','diagnostics','lock','trace'])).then(() => {
  server.listen(Number(process.argv.at(-1)), '127.0.0.1', () => console.log('Local: http://127.0.0.1:'+server.address().port));
});
""" +
            ("" if mode == 'runtime_web_signal' else f"\nprocess.on('SIGTERM', {handlers[mode]});")
        )
        supervisor = """const { fork } = require('node:child_process');
const child = fork('scripts/runtime-dev-check.mjs', [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
child.on('message', (message) => console.log('OWNER', message.type));
child.on('exit', (code) => { process.exitCode = code ?? 1; });"""
        env = {**os.environ, 'NM_TEST_APP_ROLE': 'nm_test_app_abcdef0123456789abcdef01',
               'NM_PROBE_NEXT_CLEAN': str(repo / 'apps/web/node_modules/next/dist/lib/recursive-delete.js'),
               'NM_PROBE_WEB_DIST': str(web / '.next')}
        result = subprocess.run(
            ['node', '-e', supervisor], cwd=root, env=env, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, timeout=15
        )
        assert b'PROBE_DONE' in result.stdout, result.stdout
        assert result.returncode == (0 if mode == 'runtime_ok' else 1), result.stdout
        if mode == 'runtime_api_signal':
            assert 'API 异常退出（code=null signal=SIGTERM）'.encode() in result.stdout, result.stdout
        if mode == 'runtime_web_signal':
            assert 'Web 异常退出（code=null signal=SIGTERM）'.encode() in result.stdout, result.stdout
        assert (b'OWNER runtime-shutdown-timeout' in result.stdout) == (mode == 'runtime_timeout'), result.stdout
        assert (web / 'next-env.d.ts').read_text() == declaration and types.is_file()
        assert not scan(root), scan(root)
        print('PASS', mode, flush=True)
    finally:
        cleanup(root, {})

if __name__=='__main__':
 mode=sys.argv[1]
 if mode=='listen_hosts':listen_hosts()
 elif mode.startswith('runtime_'):runtime_shutdown(mode)
 elif mode=='hot_reload':hot_reload()
 elif mode=='fatal':fatal()
 elif mode.startswith('suspend_'):suspend_job(mode)
 elif mode=='wall_clock':wall_clock()
 elif mode=='worker_kill_without_ps':worker_kill_without_ps()
 elif mode=='offline_recovery':offline_recovery()
 elif mode=='detached_child':detached_child()
 elif mode=='timeout':timeout()
 elif mode=='api_only':app_mode('api')
 elif mode=='web_only':app_mode('web')
 elif mode=='close_failure':close_failure()
 elif mode in ('cold_web_cancel', 'ready_web_term', 'unexpected_web_term'):web_termination(mode)
 else:run(mode,7000 if mode=='tty' else 1500)
