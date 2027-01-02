/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅供 P01 的固定合成页面与同源 Worker，不在页面存放或回传登录引用。
 */

export const style = `body{background:#f8f7f2;color:#23382e;font:16px/1.7 system-ui,sans-serif;margin:0}
main{max-width:31rem;margin:12vh auto;padding:2rem}header{font:600 1.1rem Georgia,serif;color:#466950}
h1{font-size:1.6rem;margin:1.6rem 0 .5rem}p{color:#56635c}output{display:block;padding:1rem;background:#e4eee4;border-left:4px solid #357157}
output[data-result="failed"]{color:#89381d;background:#f9e8d8;border-color:#ac4b2c}small{display:block;margin-top:1.2rem;color:#56635c}`;
export const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Narrative Maestro · 本机联调</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><style>${style}</style>
<main><header>Narrative Maestro</header><h1>本机工作台连接测试</h1>
<p>本次只传输测试数据，不读取作品或作者账号。</p>
<output id="status">正在核对本机入口…</output>
<small>测试结束后可关闭此页。不会更改设备配对或作品授权。</small></main><script src="/app.js"></script></html>`;
export const app = String.raw`
const statusLine = document.querySelector("#status");
const worker = new SharedWorker("/worker.js");
const port = worker.port;
worker.onerror = () => {statusLine.textContent="本机共享会话不可用"};
port.onmessage = ({data}) => {
  if (data === "first") {statusLine.textContent = "已收到首条事件";return;}
  const ok = data === "complete";
  statusLine.textContent = ok ? (location.pathname==="/start" ? "已建立测试会话，收到两条实时事件。" : "已复用测试会话，收到两条实时事件。") : data === "signed-out" ? "此页面没有登录。" : "连接未完成。";
  statusLine.dataset.result = data;
  if(ok) fetch("/observed",{method:"POST",credentials:"omit",redirect:"error",headers:{"X-P01":"synthetic","X-P01-Page":location.pathname}}).catch(()=>{});
};
port.postMessage(location.pathname === "/start" ? "start" : "read");
`;
export const worker = String.raw`
let session;
async function run(port,action) {
  if (action !== "read" && action !== "start") return;
  const init = {credentials:"omit",cache:"no-store",redirect:"error",signal:AbortSignal.timeout(45000)};
  if(action==="start" && !session){
    const login=await fetch("/login",{...init,method:"POST",headers:{"X-P01":"synthetic"}});
    if(!login.ok)throw Error();
    session=login.headers.get("X-Maestro-Web-Session");
    if(!session||!/^[a-f0-9]{32}$/.test(session))throw Error();
  }
  const headers={"X-P01":"synthetic"};
  if(session)headers["X-Maestro-Web-Session"]=session;
  const sample=await fetch("/sample",{...init,headers});
  if(sample.status===401 && !session){port.postMessage("signed-out");return;}
  if(!sample.ok || (await sample.json()).ok!==true)throw Error();
  const response=await fetch("/events",{...init,headers});
  if(!response.ok || response.headers.get("Content-Type")!=="text/event-stream")throw Error();
  const reader=response.body.pipeThrough(new TextDecoderStream()).getReader();
  let text="",first;
  while(true){
    const {done,value}=await reader.read();
    if(done)break;
    text+=value;
    if(text.length>64)throw Error();
    if(first===undefined && text.startsWith("data: first\n\n")){
      first=performance.now();
      port.postMessage("first");
    }
    if(text.includes("data: second\n\n") && (first===undefined||performance.now()-first<300))throw Error();
  }
  if(text!=="data: first\n\ndata: second\n\n")throw Error();
  port.postMessage("complete");
}
self.onconnect=({ports:[port]})=>{
  port.onmessage=({data})=>run(port,data).catch(()=>{session=undefined;port.postMessage("failed")});
};
`;
export const hex = /^[a-f0-9]{32}$/u;
