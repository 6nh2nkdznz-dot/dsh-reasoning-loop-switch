# 实现细节

## 为什么是"熔断"而不是"提醒"

`agent/pre-step` 只能在**下一个 step 边界**插入消息。当前这次模型调用已经在跑，软提醒要等它自己结束。推理循环的典型表现是输出越长越停不下来，所以软提醒经常来得太晚。

真正能在**同一次尝试内**叫停的地方是流本身。于是插件在 `llm/stream` 处包装上游流：

```
agent-loop.step()
  └─ while (true)                       ← 每次重试都重新 buildRequest
       ├─ llm.stream(request)           ← waterfall 'llm/stream' 在这里挂上
       │    └─ guard(): 累积 reasoning-delta → 判重
       │         └─ 命中 → yield finish{kind:'error'} → return
       ├─ live.finish === 'error'
       ├─ dispatch 'agent/request-error' → {kind:'retry'}
       └─ continue
```

## 三个关键事实（来自 asar 内源码）

1. `dsh-agent-loop/src/agent.ts:566` —— `if (action?.kind !== 'retry') throw ...`，即 `agent/request-error` 返回 `{kind:'retry'}` 就会 `continue`，同一个 step 重新发请求，**turn 不结束**。
2. `dsh-llm/src/assembler.ts:89` —— `case 'finish': this._finish = chunk.reason`。合成一个 finish 块即可决定本次尝试的终止原因。
3. `dsh-agent-loop/src/agent.ts:485` —— `request` 在 while 循环里重建；重试时 `session.deriveMessages()` 会读到我们刚 append 的通知，所以语言切换能延续。

## 为什么不直接改 request

`buildRequest` 最后是 `Object.freeze({...})`，`messages` 数组也被冻结（`agent.ts:740-748`）。`llm/stream` 的 listener 拿不到可写的 request，只能拿到 `options` 与 `next()`。

因此语言指令走**会话日志**：熔断时 `session.append('user/message', ...)`，下一次 `buildRequest` 从日志派生消息时自然带上。这也是它能跨 step 生效的原因。

## 判重数学

### 滚动切片哈希

固定长度切片用 32 位多项式哈希，`Math.imul` 自动取模，从上一个切片的哈希推出下一个，O(1) 每个位置：

```
h(i+1) = (h(i) - text[i] * B^(gram-1)) * B + text[i+gram]
```

`rollingGrams` 与"每位置切一次子串再哈希"的结果在自检里逐一对齐。

### 重复覆盖率

只统计"唯一率"会漏掉间歇循环：一段复述中间夹了两句新话，唯一率可能仍然不低。所以额外算一个覆盖度：

1. 统计每个切片哈希的出现次数；
2. 用差分数组标记"出现次数 ≥ 2"的切片所覆盖的字符区间；
3. 前缀和求出被覆盖字符比例。

连续复读时覆盖率接近 1；`A B A B` 交替时也接近 1；正常行文接近 0。这条指标不关心重复发生在窗口的哪个位置，因此同时覆盖尾部和中部。

## 状态机

每个会话一份状态：

```
turn         当前轮次（由 agent/pre-step 更新）
buffer       累积的推理文本（上限 windowChars*2，超出截断）
scanned      上次判重时的长度，用于 checkEvery 节流
streak       连续命中次数
retries      本 step 已熔断次数（每次 pre-step 归零）
switched     本会话是否已切换语言
```

轮次变化时清空 buffer / streak / switched；`agent/turn-stopping` 时写恢复指令并删除条目。

## 失败模式与取舍

| 情况 | 行为 |
| --- | --- |
| 判重误报 | `confirmCount=2` + `retryBudget=2` 限制影响范围；误报最多损失一次尝试 |
| 英文仍然循环 | `switched` 为真后不再包装流，直接放行 |
| 已经是英文推理 | `cjkRatio < 6%` 标为 latin，不切换 |
| 会话日志写入失败 | 熔断照常返回，只是语言切换不生效（下一次检查会重试） |
| `next()` 返回 Promise 包装的流 | `guard` 里先 `await` 再迭代，两种形态都兼容 |
