/**
 * 离线自检：不启动 harness，只验证判重数学、配置校验和熔断链路。
 *
 * 运行：node selftest.mjs
 */

import assert from 'node:assert/strict'
import {
  Config,
  analyzeWindow,
  apply,
  cjkRatio,
  examine,
  guard,
  rollingGrams,
  switchDirective,
  tailRepeats,
} from './index.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}
const checkAsync = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const settings = Config['~standard'].validate({
  enabled: true,
  minChars: 1200,
  windowChars: 8000,
  checkEvery: 400,
  gramSize: 48,
  repeatChars: 320,
  uniqueFloor: 0.45,
  dupFloor: 0.42,
  confirmCount: 2,
  retryBudget: 2,
  targetLanguage: 'en',
}).value

const LOOP_SENTENCE = '这是一个用来测试的推理句子，反复说同一件事，换几个字也不算新内容。'
const loopText = LOOP_SENTENCE.repeat(180)
const diverseParagraphs = [
  '先确认目标目录里模型加载顺序，看看是否需要重新打包。',
  '把 asar 解开的源码逐个对照，确认事件签名没有变化。',
  '再看流式累加器如何推导终止原因，结论是直接取 finish 块。',
  '于是可以合成一个错误终止，让 agent 循环进入重试分支。',
  '重试时把语言指令写进会话，后续请求自然带上新的要求。',
  '最后检查轮次收尾逻辑，确认恢复指令只写一次。',
  '顺带核对配置文件里的端口与超时，避免默认值被覆盖。',
  '如果上游返回 429，就按退避策略等待而不是立刻放弃。',
  '工具调用失败要原样上报错误文本，不能只写一句失败。',
  '会话日志是唯一可信来源，摘要只能作为线索使用。',
  '缓存目录里的旧产物需要先清理，否则会读到上一版。',
  '打包前跑一次类型检查，能提前发现签名对不上的问题。',
  '浏览器端只负责渲染，路由状态由服务端统一下发。',
  '把长文本切成窗口再统计重复，比整段比对更稳定。',
  '阈值定得太低会误判正常引用，太高又抓不住间歇复读。',
  '所以额外加了一个覆盖度指标，专门处理呼吸式循环。',
  '命中之后只切语言，不重开任务，已完成的步骤保持有效。',
  '轮次结束时写一条恢复指令，让下一轮回到默认语言。',
  '整套逻辑不依赖任何关键词表，用户原话不会被当作模式。',
  '自检只覆盖数学与链路，真实效果还要在会话里观察。',
]
const diverseText = diverseParagraphs.join('')

console.log('\n[1] 基础数学')
check('cjkRatio 对纯中文为 1', () => assert.equal(cjkRatio('推理循环'), 1))
check('cjkRatio 对纯拉丁为 0', () => assert.equal(cjkRatio('reasoning loop'), 0))
check('rollingGrams 与朴素切片一致', () => {
  const text = 'abcdefghijklmnopqrstuvwxyz0123456789abcdefghij'
  const gram = 8
  const naive = []
  for (let i = 0; i + gram <= text.length; i += 1) naive.push(text.slice(i, i + gram))
  const hashed = []
  rollingGrams(text, gram, (i) => { hashed.push(i) })
  assert.equal(hashed.length, naive.length)
  const rebuilt = hashed.map((i) => text.slice(i, i + gram))
  assert.deepEqual(rebuilt, naive)
})

console.log('\n[2] 窗口分析')
check('连续复读：覆盖率接近 1', () => {
  const { unique, coverage } = analyzeWindow(loopText.slice(-4000), 48)
  assert.ok(coverage > 0.9, `coverage=${coverage}`)
  assert.ok(unique < 0.2, `unique=${unique}`)
})
check('间歇复读：覆盖率仍然很高', () => {
  const a = '先把目录树列出来确认结构，再决定从哪个文件入手。'
  const b = '这一步只需要读文件头，不需要完整反编译整份二进制。'
  const interlaced = (a + b).repeat(30)
  const { coverage } = analyzeWindow(interlaced, 48)
  assert.ok(coverage > 0.85, `coverage=${coverage}`)
})
check('正常多段文本：覆盖率低', () => {
  const { coverage, unique } = analyzeWindow(diverseText.slice(-4000), 48)
  assert.ok(coverage < 0.15, `coverage=${coverage}`)
  assert.ok(unique > 0.7, `unique=${unique}`)
})
check('尾部重复探测', () => {
  assert.equal(tailRepeats('abcabcabcabc'.repeat(40), 64), true)
  assert.equal(tailRepeats(diverseText.slice(-2000), 64), false)
})

console.log('\n[3] 判定与指令')
check('短文本不判定', () => assert.equal(examine('有点短', settings), null))
check('拉丁推理标为 latin', () => {
  const report = examine('reasoning about the same loop again and again '.repeat(40), settings)
  assert.equal(report.latin, true)
  assert.equal(report.hit, true)
})
check('中文复读命中', () => {
  const report = examine(loopText, settings)
  assert.equal(report.hit, true)
  assert.equal(report.latin, false)
})
check('正常中文不命中', () => {
  const report = examine(diverseText, { ...settings, minChars: 200 })
  assert.equal(report.hit, false)
})
check('切换指令含目标语言', () => {
  const text = switchDirective({ unique: 0.1, coverage: 0.9, tail: false }, settings)
  assert.match(text, /English/)
  assert.match(text, /reasoning-loop-switch/)
})

console.log('\n[4] 熔断链路')
check('apply 注册四个事件', () => {
  const seen = []
  const ctx = { on: (name) => { seen.push(name) } }
  apply(ctx, settings)
  assert.deepEqual(seen.sort(), [
    'agent/pre-step',
    'agent/request-error',
    'agent/turn-stopping',
    'llm/stream',
  ])
})

const makeHarness = (overrides={}) => {
  const handlers = new Map()
  const appended = []
  const ctx = { on: (name, fn, options) => { handlers.set(name, { fn, options }) } }
  apply(ctx, {...settings,...overrides})
  const session = {
    id: 'session-1',
    append: (event, payload, options) => {
      appended.push({ event, payload, options })
      return { seq: appended.length }
    },
  }
  const agent = { session }
  return { handlers, appended, agent }
}

check('pre-step 记住 agent 与轮次', () => {
  const { handlers, agent } = makeHarness()
  const next = () => ({ kind: 'enter', messages: [] })
  const decision = handlers.get('agent/pre-step').fn({ agent, turn: 1 }, next)
  assert.deepEqual(decision, { kind: 'enter', messages: [] })
})


const delta = text => ({ type:'reasoning-delta', index:0, text })
const english = 'The same observation keeps coming back without progress. '.repeat(120)
const fresh = Array.from({length:24000}, (_,i)=>String.fromCharCode(0x4e00+(i*13)%20003)).join('')
const harness = (overrides={}) => {
  const {handlers,appended,agent} = makeHarness(overrides)
  const signal = new AbortController().signal
  const start = step => handlers.get('agent/pre-step').fn({agent,turn:1,step,signal},()=>{})
  start(1)
  const run = async (text, size=400, prefix=[], sig=signal) => {
    let closed=false, last, count=0
    async function* source(){
      try {
        yield* prefix
        for(let i=0;i<text.length;i+=size) yield delta(text.slice(i,i+size))
        yield {type:'finish',reason:{kind:'stop'}}
      } finally { closed=true }
    }
    const options=Object.freeze({sessionId:agent.session.id,signal:sig,reasoningEffort:'max'})
    for await(const c of handlers.get('llm/stream').fn(options,source)){
      last=c
      if(c.type==='finish') count++
    }
    assert.equal(count,1)
    assert.ok(closed)
    return last.reason.failure?.code ?? last.reason.kind
  }
  const decide=code=>handlers.get('agent/request-error').fn({failure:{code},signal},()=> 'pass')
  const stop=()=>handlers.get('agent/turn-stopping').fn({agent,turn:1,signal})
  return {run,start,decide,stop,appended}
}
const trip='REASONING_LOOP_SWITCH'
await checkAsync('长窗口裁剪后仍检测循环',async()=>{
  assert.equal(await harness().run(fresh.slice(0,16400)+loopText.repeat(3)),trip)
})
await checkAsync('分块无关：单字符、小块、超大块',async()=>{
  for(const n of [1,71,400,20000]) assert.equal(await harness().run(english,n),trip)
})
await checkAsync('重复段与新信息交替时放行',async()=>{
  const mixed=Array.from({length:14},(_,i)=>loopText.slice(0,260)+fresh.slice(i*140,i*140+140)).join('')
  assert.equal(await harness().run(mixed),'stop')
})
await checkAsync('正常长文本、二次引用、新内容打断连续命中',async()=>{
  for(const t of [fresh,fresh.slice(0,1400).repeat(2),loopText.slice(0,1200)+fresh])
    assert.equal(await harness().run(t), 'stop')
})
await checkAsync('不同请求不拼接；不同信号隔离',async()=>{
  const h=harness()
  for(let i=0;i<4;i++) assert.equal(await h.run(loopText.slice(0,800)),'stop')
  assert.equal(await h.run(loopText,50,[],new AbortController().signal),'stop')
})
await checkAsync('输出正文或工具参数之后不重试',async()=>{
  for(const type of ['text-delta','tool-call-delta'])
    assert.equal(await harness().run(loopText,20,[{type,text:'answer'}]),'stop')
})
await checkAsync('同一步最多一次重试，之后放行，下一步重置',async()=>{
  const h=harness()
  assert.equal(await h.run(loopText),trip)
  assert.deepEqual(await h.decide(trip),{kind:'retry'})
  assert.equal(await h.run(english),'stop')
  assert.equal(await h.run(loopText),'stop')
  assert.equal(await h.decide('RATE_LIMIT'),'pass')
  h.start(2)
  assert.equal(await h.run(loopText),trip)
  h.stop()
  assert.equal(await h.run(loopText),'stop')
  assert.deepEqual(h.appended,[])
})
console.log('\n[5] 配置校验')
check('未知键被拒', () => {
  const result = Config['~standard'].validate({ nope: 1 })
  assert.ok(result.issues.some((issue) => issue.message.includes('unknown config key')))
})
check('交叉校验：repeatChars 过大被拒', () => {
  const result = Config['~standard'].validate({ windowChars: 1000, repeatChars: 900 })
  assert.ok(result.issues.length > 0)
})
check('合法配置原样返回', () => {
  const result = Config['~standard'].validate({ confirmCount: 3 })
  assert.equal(result.value.confirmCount, 3)
  assert.equal(result.value.targetLanguage, 'en')
})

function generate(seed,mode) {
  function pick(s){seed=(Math.imul(seed,1664525)+1013904223)>>>0;const a=s.split('|');return a[seed%a.length]}
  let out=''
  for(let i=0;i<150;i++){
    const d=pick('等等|不对|未必|说不通|不一定|不确定|好像不妥')
    const r=pick('再想想|重新检查|重新审视|回到最初|重新考虑|换个角度|从头再来')
    const a=pick('队列阻塞|请求超时|等待队列|连接延迟|队列延迟')
    const b=pick('假设|猜测|推测')
    const c=pick('成立|可靠|合理|正确|可信')
    const z=pick('结论|观点|判断')
    const y=pick('应该|需要|还得|或许要|是不是要')
    const e=pick('wait|not sure|not necessarily|might be wrong|uncertain')
    const f=pick('reconsider|revisit|check again|go back|rethink|start over|think again')
    const g=pick('queue blocking|request timeout|queue delay|connection delay|request latency')
    const h=pick('assumption|hypothesis|supposition')
    const j=pick('valid|true|correct|plausible|reasonable')
    const k=pick('need to|ought to|might|must|should')
    const m=pick('cause|source|reason|explanation|origin')
    if (mode==='en') out+=e+', is the '+h+' about '+g+' '+j+'? I '+k+' '+f+' the '+m+' of '+g+'. '
    else out+=(mode==='plain'?'考虑':d)+'，关于'+a+'的'+b+'真的'+c+'吗？'+y+r+'，这个'+z+'是否'+c+'？'+(mode==='data'?'样本'+i+'。':mode==='proof'?'由此可得新条件。':mode==='novel'?fresh.slice(i*24,i*24+24):'')
  }
  return out
}

for(const mode of ['zh','en']) await checkAsync(mode+' 仅语义相似放行，逐字保护仍有效',async()=>{
  for(const size of [1,93,20000]){
    const h=harness(), t=generate(111,mode)
    assert.equal(await h.run(t,size),'stop')
    assert.equal(await h.run(t,size),'stop')
    assert.equal(await h.run(loopText),trip)
    assert.deepEqual(h.appended,[])
  }
})
for(const mode of ['data','novel','plain','proof']) await checkAsync(mode+' 正常进展不触发',async()=>{
  assert.equal(await harness().run(generate(234,mode)), 'stop')
})
await checkAsync('短暂犹豫和最后出现的新信息不触发',async()=>{
  const t=generate(77,'zh')
  assert.equal(await harness().run(t.slice(0,3199)), 'stop')
  assert.equal(await harness().run(t.slice(0,3120)+fresh.slice(0,80)), 'stop')
  assert.equal(await harness().run(t.slice(0,3100)+generate(7,'data')), 'stop')
})
await checkAsync('关闭语义检测不影响逐字检测',async()=>{
  const h=harness({semanticGuard:false})
  assert.equal(await h.run(generate(11,'zh')), 'stop')
  assert.equal(await h.run(loopText),trip)
  assert.equal(Config['~standard'].validate({semanticGuard:false}).value.semanticGuard,false)
})
await checkAsync('已开始回答、工具调用和独立请求不误重试',async()=>{
  const t=generate(3,'en'),h=harness()
  for(const type of ['text-delta','tool-call-delta'])
    assert.equal(await h.run(t,80,[{type,text:'answer'}]),'stop')
  for(let i=0;i<3;i++) assert.equal(await h.run(t.slice(0,2400)), 'stop')
})
const rows = fn => Array.from({length:180},(_,i)=>fn(i)+'\n').join('')
const samples={
  memory:rows(i=>'内存信息 | 当前进程的虚拟内存使用状况与上次采样结果进行对比，以下为本次采样的常驻物理内存与共享页面所占空间 | RSS: '+(1820+i)+' MiB'),
  address:rows(i=>'0x'+(0x70000000+i*16).toString(16)+'  '+ '00 '.repeat(32)),
  table:rows(i=>'| '+i+' | '+ '-------------------- | '.repeat(5)),
  constant:rows(i=>'MemAvailable: 128000 kB  MemFree: 84000 kB'),
  prose:'这段模拟推理在不停地重复同一个结论，没有任何改变。'.repeat(240)
}

for(const [name,text] of Object.entries(samples)) if(name!=='prose'){
  await checkAsync(name+' 数据输出放行，后续纯文本循环仍可检测',async()=>{
    for(const size of [1,73,4096,50000]){
      const h=harness()
      assert.equal(await h.run(text,size),'stop')
      assert.equal(await h.run(text+samples.prose,size),trip)
      assert.deepEqual(h.appended,[])
    }
  })
}
await checkAsync('短复读不触发', async()=>assert.equal(await harness().run(loopText.slice(0,2400)),'stop'))
const failure = {code:'PI_AI_ERROR',message:'Provider finish_reason: repetition'}
async function trial(prefix=[],error=failure,aborted=false) {
  const hooks={}, ctrl=new AbortController(),signal=ctrl.signal
  let writes=0
  const agent={session:{id:'mock',append(){writes++}}}
  apply({on:(k,f)=>hooks[k]=f},Config['~standard'].validate({}).value)
  const event={agent,turn:1,step:1,signal}
  hooks['agent/pre-step'](event,()=>{})
  const results=[]
  for(let i=0;i<2;i++){
    const end={type:'finish',reason:{kind:'error',failure:error}}
    const input=[...prefix,end]
    const out=[]
    for await(const c of hooks['llm/stream']({sessionId:'mock',signal,reasoningEffort:'max'},()=>input))out.push(c)
    if(out.at(-1)!==end) throw Error('changed upstream finish')
    if(aborted)ctrl.abort()
    const result=await hooks['agent/request-error']({...event,failure:{...error}},()=>({kind:'pass'}))
    results.push(result.kind)
  }
  if(writes)throw Error('session write')
  return results.join('/')
}
const cases={
  before:[[{type:'reasoning-delta',text:'checking'}]],
  text:[[{type:'text-delta',text:'answer'}]],
  tool:[[{type:'block-start',blockType:'tool-call'}]],
  cancelled:[[],failure,true],
  network:[[],{...failure,message:'Provider finish_reason: network_error'}],
  filter:[[],{...failure,message:'Provider finish_reason: content_filter'}],
  other:[[],{...failure,code:'OTHER'}]
}

for(const [name,args] of Object.entries(cases)) await checkAsync('provider '+name,async()=>{
  assert.equal(await trial(...args),name==='before'?'retry/pass':'pass/pass')
})
console.log(`\nALL PASS (${passed})`)
