# 端到端认证协议补充（Electron 版 / Rust 版互通）

完整的信令与认证流程见 SPEC.md 第 4 节。本文件只记录**跨实现必须一致**、且 SPEC 里不便展开的字段语义。

## auth-result 成功回包（被控端 → 控制端）

```json
{ "kind": "auth-result", "ok": true, "via": "fixed", "matched": "fixed", "confirm": "<hex>" }
```

| 字段 | 版本 | 语义 |
|---|---|---|
| `via` | 0.1.0 起 | 这次 SPAKE2 认证命中的验证方式：`"temp"`（临时验证码）或 `"fixed"`（固定密码）。控制端用 `keys[via]` 校验 `confirm`，所以 `via` 被会话密钥认证过，中间人改不了 |
| `matched` | 0.1.10 起 | 与 `via` 相同的值，显式表示「这次匹配的是固定密码还是临时验证码」，给控制端「记住密码」用。被控端必须发，且必须等于 `via` |
| `confirm` | 0.1.0 起 | `HMAC(K, 'host-confirm')` |

被控端两种方式都开着、用户输入的码同时等于两者时，按 `temp`、`fixed` 的顺序取第一个命中的。

## 控制端「记住密码」（0.1.10）

验证框有勾选「记住密码（下次自动连接）」，默认勾选。

**什么时候保存**（Electron：`auth.rememberDecision`）
- 认证成功，且 `confirm` 校验通过；
- 勾了「记住密码」；
- `via === "fixed"`；如果回包带了 `matched`，还要 `matched === via`，不一致就不保存（保守）。
  - 0.1.9 及更早的被控端没有 `matched`：`via` 已被 confirm 认证，照样可以保存。
- 临时验证码（`via === "temp"`）一律不保存，因为它每次都会变。
- 没勾「记住密码」并认证成功：清除这台设备以前保存的密码。

**怎么保存**
- 存在控制端历史设备记录里（按对方 9 位设备 ID），用系统加密：
  - Electron：`safeStorage.encryptString`，配置里存 `devices[].savedPw = "enc:<base64>"`；`isEncryptionAvailable()` 为假、或 Linux 上后端是 `basic_text` 时**不保存**。
  - Rust：系统钥匙串 / Windows DPAPI（keyring crate 或同等）；不可用就不保存。
- 绝不明文落盘、不写日志、不交给渲染进程 / 界面（界面只拿到「有没有保存」的布尔值）。

**下次连接**
1. 收到这个会话的**第一个** `challenge`，且 `ys.fixed` 存在、本机有这台设备保存的密码 → 不弹验证框，只用保存的密码回应 `fixed` 份额：`{kind:'auth', xs:{fixed:X}, tags:{fixed:tag}}`（不拿它去碰临时码）。每个会话只自动试一次；「重新连接」算新会话。
   - `ys` 里没有 `fixed`（对方没开固定密码）时不自动试，照常弹框，免得白白消耗被控端的失败次数；保存的密码保留。
2. 收到 `auth-result ok:false, reason:'bad-code'`（对方改了密码或关了固定密码）→ 删除保存的密码，照常弹验证框并提示「保存的密码已失效」。被控端随后会发新的 challenge，用户手动输入。自动尝试计入被控端的失败次数（与手动输错一样）。
3. 其它失败原因（`locked` / `busy` / `disabled` / `rejected` 等）不删除保存的密码。

**清除**：设备列表「更多」菜单里有「清除保存的密码」；删除设备记录也一并删除。
