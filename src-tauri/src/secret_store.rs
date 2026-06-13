//! credential-store 的 Rust 侧：用 `keyring` crate 把敏感明文（Access Token / 完整 API Key）
//! 写入 / 解析 / 删除于 OS 安全存储（Windows Credential Manager·DPAPI、macOS Keychain），
//! 并把底层错误归一为统一的错误 `kind` 矩阵暴露给 TS 侧。
//!
//! 安全纪律（spec §4.2 / §3.4）：
//! - 明文只在 store 入参、resolve 返回值、桥的瞬时传输三处合法存在；不驻留长生命周期变量、不进日志/错误。
//! - 任何对外错误消息一律脱敏 bearer / sk / authorization 片段。
//! - OS 安全存储不可用时一律以 `unavailable` 失败，**绝不**把明文降级落明文文件兜底。
//!
//! 底层存储经 [`SecretBackend`] trait 抽象：真机用 [`KeyringBackend`]，单测注入 [`MemoryBackend`]，
//! 测试不触达真实 OS keychain（spec §4.1 / §5.1）。

/// 产品标识：底层条目以此为前缀与同机其它应用隔离（spec §3.3.2）。
/// 与 `tauri.conf.json` 的 `identifier` 对齐。
const PRODUCT_ID: &str = "com.evestudio.deploy-newapi-tool";

/// 受控 namespace 枚举（spec §3.4）。MVP 仅这两个；新增须经 change 扩充。
const NAMESPACE_DEPLOY_NEWAPI: &str = "deploy-newapi";
const NAMESPACE_KEY: &str = "key";

/// probeAvailability 使用的专用自检条目 id；读写后即删，绝不触碰真实凭据（spec §3.3.7）。
const PROBE_ID: &str = "__probe__";

/// 统一错误 kind（spec §3.2 矩阵）。序列化为 snake_case 字符串供 TS 侧归一。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretErrorKind {
    /// OS 安全存储整体不可达（被禁 / 被锁 / 平台不支持）。
    Unavailable,
    /// secretRef 合法但底层无此条目（从未写 / 已删）。
    NotFound,
    /// secretRef 形态非法 / 非 canonical / namespace 越界——不触达底层存储。
    InvalidRef,
    /// 底层可达但本次操作被系统拒绝 / 权限不足。
    Denied,
    /// 兜底：未能归入上述任一类的底层 / 桥 / 编解码失败。
    Unknown,
}

impl SecretErrorKind {
    pub fn as_str(self) -> &'static str {
        match self {
            SecretErrorKind::Unavailable => "unavailable",
            SecretErrorKind::NotFound => "not_found",
            SecretErrorKind::InvalidRef => "invalid_ref",
            SecretErrorKind::Denied => "denied",
            SecretErrorKind::Unknown => "unknown",
        }
    }
}

/// `unavailable` 的结构化细分（spec §3.2 / G6）：区分「可恢复锁定」与「被禁/不支持」。
/// 精确触发判定为 impl-time 启发式（spec §7），不改「绝不落明文兜底」硬原则。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnavailableReason {
    /// 如 Keychain locked：用户解锁后可恢复。
    Locked,
    /// 如组策略禁用 / 平台缺失：不可恢复。
    Platform,
}

impl UnavailableReason {
    fn as_str(self) -> &'static str {
        match self {
            UnavailableReason::Locked => "locked",
            UnavailableReason::Platform => "platform",
        }
    }

    fn recoverable(self) -> bool {
        matches!(self, UnavailableReason::Locked)
    }
}

/// 模块内部错误：kind + 已脱敏消息 +（unavailable 时）可选细分。
#[derive(Debug, Clone)]
pub struct SecretError {
    pub kind: SecretErrorKind,
    pub message: String,
    pub reason: Option<UnavailableReason>,
}

impl SecretError {
    fn new(kind: SecretErrorKind, message: impl Into<String>) -> Self {
        SecretError {
            kind,
            message: redact(&message.into()),
            reason: None,
        }
    }

    fn unavailable(reason: UnavailableReason, message: impl Into<String>) -> Self {
        SecretError {
            kind: SecretErrorKind::Unavailable,
            message: redact(&message.into()),
            reason: Some(reason),
        }
    }

    fn invalid_ref(message: impl Into<String>) -> Self {
        SecretError::new(SecretErrorKind::InvalidRef, message)
    }
}

/// 跨桥序列化形态（spec §3.2 / §4.3「双端一致契约」）。明文绝不出现于此。
#[derive(serde::Serialize)]
pub struct SecretErrorPayload {
    pub kind: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recoverable: Option<bool>,
}

impl From<SecretError> for SecretErrorPayload {
    fn from(err: SecretError) -> Self {
        SecretErrorPayload {
            kind: err.kind.as_str(),
            message: err.message,
            reason: err.reason.map(UnavailableReason::as_str),
            recoverable: err.reason.map(UnavailableReason::recoverable),
        }
    }
}

/// probeAvailability 的结论（spec §3.2 / §3.3.7）。输出不含任何凭据内容。
#[derive(serde::Serialize)]
pub struct ProbeResult {
    pub available: bool,
    /// 平台标识：win / mac / linux / unknown。
    pub platform: &'static str,
    /// 不可用时的细分（与 unavailable 同口径）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recoverable: Option<bool>,
    /// 已脱敏的可读归因，可空。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// 当前平台标识（spec §3.3.8）。
pub fn current_platform() -> &'static str {
    if cfg!(target_os = "windows") {
        "win"
    } else if cfg!(target_os = "macos") {
        "mac"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        "unknown"
    }
}

// ---------------------------------------------------------------------------
// secretRef 编解码（spec §3.3.1 / §3.4）
// canonical 形态：`secure:<namespace>/<id>`，单段 ns、单段 id，namespace 受控枚举，
// 重编码须回到原串。Rust 侧据此解码出 (namespace,id) 并派生底层条目键。
// ---------------------------------------------------------------------------

const SECURE_PREFIX: &str = "secure:";

/// 解码后的引用部件。
struct RefParts {
    namespace: String,
    id: String,
}

fn is_controlled_namespace(ns: &str) -> bool {
    ns == NAMESPACE_DEPLOY_NEWAPI || ns == NAMESPACE_KEY
}

/// 把 (namespace,id) 编码为 canonical secretRef。仅供内部 / 测试断言可逆性。
fn encode_ref(namespace: &str, id: &str) -> String {
    format!("{SECURE_PREFIX}{namespace}/{id}")
}

/// 解码 secretRef → (namespace,id)；非 canonical 一律 `invalid_ref` 且不触底层。
fn decode_ref(secret_ref: &str) -> Result<RefParts, SecretError> {
    let rest = secret_ref
        .strip_prefix(SECURE_PREFIX)
        .ok_or_else(|| SecretError::invalid_ref("secretRef must start with secure: prefix"))?;

    // 必须恰为单段 ns / 单段 id：exactly 一个 '/'，两段均非空且不含 '/'。
    let mut segments = rest.splitn(2, '/');
    let namespace = segments.next().unwrap_or("");
    let id = match segments.next() {
        Some(id) => id,
        None => return Err(SecretError::invalid_ref("secretRef missing id segment")),
    };

    if namespace.is_empty() || id.is_empty() {
        return Err(SecretError::invalid_ref("secretRef has empty namespace or id"));
    }
    if id.contains('/') {
        return Err(SecretError::invalid_ref("secretRef id must be a single segment"));
    }
    if !is_controlled_namespace(namespace) {
        return Err(SecretError::invalid_ref("secretRef namespace is not in the controlled set"));
    }

    // 重编码须回到原串（canonical 自反校验）。
    if encode_ref(namespace, id) != secret_ref {
        return Err(SecretError::invalid_ref("secretRef is not canonical"));
    }

    Ok(RefParts {
        namespace: namespace.to_string(),
        id: id.to_string(),
    })
}

/// 底层条目键由 (产品标识 + namespace + id) 派生（spec §3.3.2，实现细节不进对外契约）。
/// 返回 (service, account)：service 隔离产品+namespace，account 为逻辑 id。
fn entry_key(parts: &RefParts) -> (String, String) {
    let service = format!("{PRODUCT_ID}:{}", parts.namespace);
    (service, parts.id.clone())
}

// ---------------------------------------------------------------------------
// 底层存储抽象（spec §4.1 可注入）
// ---------------------------------------------------------------------------

/// 底层 OS 安全存储后端抽象。错误已是归一后的 [`SecretError`]。
pub trait SecretBackend: Send + Sync {
    fn set(&self, service: &str, account: &str, plaintext: &str) -> Result<(), SecretError>;
    /// 读不到条目时返回 `Ok(None)`（由调用方决定是否映射为 not_found）。
    fn get(&self, service: &str, account: &str) -> Result<Option<String>, SecretError>;
    fn delete(&self, service: &str, account: &str) -> Result<(), SecretError>;
}

/// 真机后端：keyring crate（Win Credential Manager/DPAPI、mac Keychain）。
pub struct KeyringBackend;

impl KeyringBackend {
    fn entry(service: &str, account: &str) -> Result<keyring::Entry, SecretError> {
        keyring::Entry::new(service, account).map_err(map_keyring_error)
    }
}

impl SecretBackend for KeyringBackend {
    fn set(&self, service: &str, account: &str, plaintext: &str) -> Result<(), SecretError> {
        let entry = Self::entry(service, account)?;
        entry.set_password(plaintext).map_err(map_keyring_error)
    }

    fn get(&self, service: &str, account: &str) -> Result<Option<String>, SecretError> {
        let entry = Self::entry(service, account)?;
        match entry.get_password() {
            Ok(plaintext) => Ok(Some(plaintext)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(other) => Err(map_keyring_error(other)),
        }
    }

    fn delete(&self, service: &str, account: &str) -> Result<(), SecretError> {
        let entry = Self::entry(service, account)?;
        match entry.delete_credential() {
            Ok(()) => Ok(()),
            // 删除幂等：底层无此条目视为成功（spec §3.4 删除幂等）。
            Err(keyring::Error::NoEntry) => Ok(()),
            Err(other) => Err(map_keyring_error(other)),
        }
    }
}

/// 把 `keyring::Error` 归一为统一 kind（spec §3.2 矩阵 / §7 impl-time 判据）。
///
/// 映射依据 keyring 3.x 的 `Error` 变体：
/// - `NoEntry`              → not_found（仅在未被 get/delete 提前吞掉时兜底到此）
/// - `NoStorageAccess`      → unavailable·locked（存储后端可达但访问被锁，用户解锁后可恢复）
///   除非其消息含明确「拒绝/权限」信号 → denied
/// - `PlatformFailure`      → 若消息含拒绝/权限信号 → denied；否则 unavailable·platform（不可恢复）
/// - 其余（BadEncoding / TooLong / Invalid / Ambiguous / …） → unknown
fn map_keyring_error(err: keyring::Error) -> SecretError {
    match err {
        keyring::Error::NoEntry => SecretError::new(SecretErrorKind::NotFound, "credential entry not found"),
        keyring::Error::NoStorageAccess(inner) => {
            let text = inner.to_string();
            if looks_like_denied(&text) {
                SecretError::new(SecretErrorKind::Denied, format!("secret store access denied: {text}"))
            } else {
                SecretError::unavailable(
                    UnavailableReason::Locked,
                    format!("secret store is locked or unavailable: {text}"),
                )
            }
        }
        keyring::Error::PlatformFailure(inner) => {
            let text = inner.to_string();
            if looks_like_denied(&text) {
                SecretError::new(SecretErrorKind::Denied, format!("secret store operation denied: {text}"))
            } else {
                SecretError::unavailable(
                    UnavailableReason::Platform,
                    format!("secret store backend is unavailable: {text}"),
                )
            }
        }
        other => SecretError::new(SecretErrorKind::Unknown, format!("secret store error: {other}")),
    }
}

/// 启发式判定底层错误是否为「拒绝/权限不足」（区别于整体 unavailable，spec §3.2）。
/// 这是 impl-time 启发式（spec §7），真机钉死前以字符串信号近似；
/// 「绝不落明文兜底」硬原则与本判定无关。
fn looks_like_denied(text: &str) -> bool {
    let lower = text.to_lowercase();
    lower.contains("denied")
        || lower.contains("not permitted")
        || lower.contains("permission")
        || lower.contains("access is denied")
        || lower.contains("errsecauthfailed")
        // Windows: ERROR_ACCESS_DENIED == 5
        || lower.contains("(os error 5)")
}

// ---------------------------------------------------------------------------
// 脱敏（spec §3.3.10 / §4.2）——与 TS 侧 redactSecret 同口径。
// ---------------------------------------------------------------------------

/// 脱敏 bearer / sk / authorization 片段。即便底层错误文本意外带入凭据样式串也被遮蔽。
pub fn redact(input: &str) -> String {
    // 逐行扫描，三类模式各自替换。避免引第三方 regex crate（保持依赖最小）。
    let mut out = String::with_capacity(input.len());
    for (idx, line) in input.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        out.push_str(&redact_line(line));
    }
    out
}

fn redact_line(line: &str) -> String {
    let lower = line.to_lowercase();
    // authorization: bearer <tok>  → 整体遮蔽
    if let Some(pos) = lower.find("authorization") {
        if lower[pos..].contains("bearer") {
            return format!("{}authorization: Bearer [redacted]", &line[..pos]);
        }
    }

    let mut result = String::with_capacity(line.len());
    let mut chars = line.char_indices().peekable();
    while let Some((i, _)) = chars.peek().copied() {
        let remaining = &line[i..];
        let remaining_lower = lower[i..].to_string();

        if remaining_lower.starts_with("bearer ") {
            result.push_str("Bearer [redacted]");
            // 跳过 "bearer " 及随后的 token 字符（非空白/逗号/闭括号）。
            advance(&mut chars, "bearer ".len());
            skip_token(&mut chars, line);
            continue;
        }
        if remaining.starts_with("sk-") && is_secret_like_sk(remaining) {
            result.push_str("sk-[redacted]");
            advance(&mut chars, 3);
            skip_sk_body(&mut chars, line);
            continue;
        }

        let (_, ch) = chars.next().unwrap();
        result.push(ch);
    }
    result
}

fn advance(chars: &mut std::iter::Peekable<std::str::CharIndices<'_>>, mut n: usize) {
    while n > 0 {
        if chars.next().is_none() {
            return;
        }
        n -= 1;
    }
}

fn skip_token(chars: &mut std::iter::Peekable<std::str::CharIndices<'_>>, _line: &str) {
    while let Some((_, ch)) = chars.peek().copied() {
        if ch.is_whitespace() || ch == ',' || ch == '}' {
            break;
        }
        chars.next();
    }
}

/// sk- 后须至少 5 个 [A-Za-z0-9._-] 才视为密钥样式（与 TS redactSecret 的 {4,} 量词对齐：首字符 + 4）。
fn is_secret_like_sk(s: &str) -> bool {
    let body = &s[3..];
    let mut count = 0usize;
    let first_ok = body
        .chars()
        .next()
        .map(|c| c.is_ascii_alphanumeric())
        .unwrap_or(false);
    if !first_ok {
        return false;
    }
    for c in body.chars() {
        if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
            count += 1;
        } else {
            break;
        }
    }
    count >= 5
}

fn skip_sk_body(chars: &mut std::iter::Peekable<std::str::CharIndices<'_>>, _line: &str) {
    while let Some((_, ch)) = chars.peek().copied() {
        if ch.is_ascii_alphanumeric() || ch == '.' || ch == '_' || ch == '-' {
            chars.next();
        } else {
            break;
        }
    }
}

// ---------------------------------------------------------------------------
// 五原语（spec §3.3.3–§3.3.7）——对一个注入的 [`SecretBackend`] 操作。
// 明文仅作瞬时入参 / 返回值，不驻留长生命周期变量。
// ---------------------------------------------------------------------------

/// store：把明文写入对应条目，回传 canonical secretRef。同 (namespace,id) 覆盖。
pub fn store(
    backend: &dyn SecretBackend,
    namespace: &str,
    id: &str,
    plaintext: &str,
) -> Result<String, SecretError> {
    if !is_controlled_namespace(namespace) {
        return Err(SecretError::invalid_ref("namespace is not in the controlled set"));
    }
    if id.is_empty() || id.contains('/') {
        return Err(SecretError::invalid_ref("id must be a single non-empty segment"));
    }
    let parts = RefParts {
        namespace: namespace.to_string(),
        id: id.to_string(),
    };
    let (service, account) = entry_key(&parts);
    backend.set(&service, &account, plaintext)?;
    Ok(encode_ref(namespace, id))
}

/// resolve：解码 secretRef → 读底层条目 → 回传明文。无条目 → not_found。
pub fn resolve(backend: &dyn SecretBackend, secret_ref: &str) -> Result<String, SecretError> {
    let parts = decode_ref(secret_ref)?;
    let (service, account) = entry_key(&parts);
    match backend.get(&service, &account)? {
        Some(plaintext) => Ok(plaintext),
        None => Err(SecretError::new(SecretErrorKind::NotFound, "credential entry not found")),
    }
}

/// remove：解码 secretRef → 删除底层条目；幂等成功。
pub fn remove(backend: &dyn SecretBackend, secret_ref: &str) -> Result<(), SecretError> {
    let parts = decode_ref(secret_ref)?;
    let (service, account) = entry_key(&parts);
    backend.delete(&service, &account)
}

/// exists：secretRef 是否仍可解析为明文；不回传明文。
pub fn exists(backend: &dyn SecretBackend, secret_ref: &str) -> Result<bool, SecretError> {
    let parts = decode_ref(secret_ref)?;
    let (service, account) = entry_key(&parts);
    Ok(backend.get(&service, &account)?.is_some())
}

/// probeAvailability：以最小副作用探测当前平台 OS 安全存储是否可用。
/// 用一个专用自检条目（namespace=deploy-newapi、id=`__probe__`）写→读→删，绝不触碰真实凭据。
/// 删除失败不影响可用性结论（自检条目残留口径见 change §7 / 回滚策略）。
pub fn probe_availability(backend: &dyn SecretBackend) -> ProbeResult {
    let parts = RefParts {
        namespace: NAMESPACE_DEPLOY_NEWAPI.to_string(),
        id: PROBE_ID.to_string(),
    };
    let (service, account) = entry_key(&parts);
    const PROBE_VALUE: &str = "probe";

    match backend.set(&service, &account, PROBE_VALUE) {
        Ok(()) => {
            // 回读校验（不强制相等：能读到即视为可用），随后尽力删除。
            let read = backend.get(&service, &account);
            let _ = backend.delete(&service, &account);
            match read {
                Ok(_) => ProbeResult {
                    available: true,
                    platform: current_platform(),
                    reason: None,
                    recoverable: None,
                    message: None,
                },
                Err(err) => probe_failure(err),
            }
        }
        Err(err) => probe_failure(err),
    }
}

fn probe_failure(err: SecretError) -> ProbeResult {
    let (reason, recoverable) = match err.kind {
        SecretErrorKind::Unavailable => (
            err.reason.map(UnavailableReason::as_str),
            err.reason.map(UnavailableReason::recoverable),
        ),
        _ => (None, None),
    };
    ProbeResult {
        available: false,
        platform: current_platform(),
        reason,
        recoverable,
        message: Some(err.message),
    }
}

// ---------------------------------------------------------------------------
// 测试用内存后端（spec §4.1 / §5.1：不触达真实 OS keychain）。
// ---------------------------------------------------------------------------

/// 进程内内存后端，供单测注入。可选模拟「不可用」「拒绝」态以覆盖错误归一。
/// 仅测试用（生产经 [`KeyringBackend`]）；故 cfg(test) 门控避免非测试构建的 dead-code 警告。
#[cfg(test)]
use std::collections::HashMap;
#[cfg(test)]
use std::sync::Mutex;

#[cfg(test)]
pub struct MemoryBackend {
    entries: Mutex<HashMap<(String, String), String>>,
    mode: BackendMode,
}

#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackendMode {
    Ok,
    UnavailableLocked,
    UnavailablePlatform,
    Denied,
}

#[cfg(test)]
impl MemoryBackend {
    pub fn new() -> Self {
        MemoryBackend {
            entries: Mutex::new(HashMap::new()),
            mode: BackendMode::Ok,
        }
    }

    pub fn with_mode(mode: BackendMode) -> Self {
        MemoryBackend {
            entries: Mutex::new(HashMap::new()),
            mode,
        }
    }

    fn fault(&self) -> Option<SecretError> {
        match self.mode {
            BackendMode::Ok => None,
            BackendMode::UnavailableLocked => Some(SecretError::unavailable(
                UnavailableReason::Locked,
                "memory backend simulated lock",
            )),
            BackendMode::UnavailablePlatform => Some(SecretError::unavailable(
                UnavailableReason::Platform,
                "memory backend simulated platform failure",
            )),
            BackendMode::Denied => Some(SecretError::new(
                SecretErrorKind::Denied,
                "memory backend simulated denial",
            )),
        }
    }
}

#[cfg(test)]
impl Default for MemoryBackend {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
impl SecretBackend for MemoryBackend {
    fn set(&self, service: &str, account: &str, plaintext: &str) -> Result<(), SecretError> {
        if let Some(err) = self.fault() {
            return Err(err);
        }
        self.entries
            .lock()
            .unwrap()
            .insert((service.to_string(), account.to_string()), plaintext.to_string());
        Ok(())
    }

    fn get(&self, service: &str, account: &str) -> Result<Option<String>, SecretError> {
        if let Some(err) = self.fault() {
            return Err(err);
        }
        Ok(self
            .entries
            .lock()
            .unwrap()
            .get(&(service.to_string(), account.to_string()))
            .cloned())
    }

    fn delete(&self, service: &str, account: &str) -> Result<(), SecretError> {
        if let Some(err) = self.fault() {
            return Err(err);
        }
        self.entries
            .lock()
            .unwrap()
            .remove(&(service.to_string(), account.to_string()));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SK: &str = "sk-live-ABCDEFG1234567890";

    #[test]
    fn store_returns_canonical_secret_ref_without_plaintext() {
        let backend = MemoryBackend::new();
        let secret_ref = store(&backend, NAMESPACE_DEPLOY_NEWAPI, "access-token", "tok-plain-123").unwrap();
        assert_eq!(secret_ref, "secure:deploy-newapi/access-token");
        assert!(!secret_ref.contains("tok-plain-123"));
    }

    #[test]
    fn store_key_namespace_uses_token_id() {
        let backend = MemoryBackend::new();
        let secret_ref = store(&backend, NAMESPACE_KEY, "tok_42", SK).unwrap();
        assert_eq!(secret_ref, "secure:key/tok_42");
    }

    #[test]
    fn resolve_returns_stored_plaintext_only_at_boundary() {
        let backend = MemoryBackend::new();
        let secret_ref = store(&backend, NAMESPACE_KEY, "tok_1", SK).unwrap();
        assert_eq!(resolve(&backend, &secret_ref).unwrap(), SK);
    }

    #[test]
    fn store_overwrites_existing_value() {
        let backend = MemoryBackend::new();
        let secret_ref = store(&backend, NAMESPACE_DEPLOY_NEWAPI, "access-token", "old").unwrap();
        store(&backend, NAMESPACE_DEPLOY_NEWAPI, "access-token", "new").unwrap();
        assert_eq!(resolve(&backend, &secret_ref).unwrap(), "new");
    }

    #[test]
    fn resolve_invalid_ref_does_not_touch_backend() {
        let backend = MemoryBackend::new();
        for bad in [
            "deploy-newapi/access-token", // 缺前缀
            "secure:unknown/x",           // namespace 越界
            "secure:deploy-newapi",       // 缺 id 段
            "secure:deploy-newapi/a/b",   // id 多段
            "secure:/access-token",       // 空 namespace
            "secure:deploy-newapi/",      // 空 id
        ] {
            let err = resolve(&backend, bad).unwrap_err();
            assert_eq!(err.kind, SecretErrorKind::InvalidRef, "ref={bad}");
        }
    }

    #[test]
    fn resolve_missing_entry_is_not_found() {
        let backend = MemoryBackend::new();
        let err = resolve(&backend, "secure:key/never-written").unwrap_err();
        assert_eq!(err.kind, SecretErrorKind::NotFound);
    }

    #[test]
    fn unavailable_is_distinct_from_not_found_and_never_falls_back() {
        let backend = MemoryBackend::with_mode(BackendMode::UnavailableLocked);
        let err = store(&backend, NAMESPACE_DEPLOY_NEWAPI, "access-token", "plain").unwrap_err();
        assert_eq!(err.kind, SecretErrorKind::Unavailable);
        assert_eq!(err.reason, Some(UnavailableReason::Locked));
        // 不可用即失败，绝无明文兜底：store 返回 Err 而非任何 Ok(secretRef)。
    }

    #[test]
    fn denied_is_distinct_kind() {
        let backend = MemoryBackend::with_mode(BackendMode::Denied);
        let err = resolve(&backend, "secure:key/tok_1").unwrap_err();
        assert_eq!(err.kind, SecretErrorKind::Denied);
    }

    #[test]
    fn remove_is_idempotent_and_exists_false_after() {
        let backend = MemoryBackend::new();
        let secret_ref = store(&backend, NAMESPACE_KEY, "tok_x", SK).unwrap();
        assert!(exists(&backend, &secret_ref).unwrap());
        remove(&backend, &secret_ref).unwrap();
        assert!(!exists(&backend, &secret_ref).unwrap());
        // 再删一个已不存在的条目：幂等成功。
        remove(&backend, &secret_ref).unwrap();
        // 删后 resolve → not_found。
        assert_eq!(resolve(&backend, &secret_ref).unwrap_err().kind, SecretErrorKind::NotFound);
    }

    #[test]
    fn probe_available_with_memory_backend() {
        let backend = MemoryBackend::new();
        let result = probe_availability(&backend);
        assert!(result.available);
        // 自检条目写读删后不残留。
        assert!(!exists(&backend, "secure:deploy-newapi/__probe__").unwrap());
    }

    #[test]
    fn probe_unavailable_reports_reason() {
        let backend = MemoryBackend::with_mode(BackendMode::UnavailablePlatform);
        let result = probe_availability(&backend);
        assert!(!result.available);
        assert_eq!(result.reason, Some("platform"));
        assert_eq!(result.recoverable, Some(false));
    }

    #[test]
    fn secret_ref_round_trips() {
        for (ns, id) in [("deploy-newapi", "access-token"), ("key", "tok_99")] {
            let encoded = encode_ref(ns, id);
            let parts = decode_ref(&encoded).unwrap();
            assert_eq!(parts.namespace, ns);
            assert_eq!(parts.id, id);
        }
    }

    #[test]
    fn redact_masks_bearer_sk_and_authorization() {
        assert_eq!(redact("Bearer abcDEF123._-xyz"), "Bearer [redacted]");
        assert_eq!(redact(&format!("key={SK}")), "key=sk-[redacted]");
        assert_eq!(
            redact("authorization: Bearer abcDEF123"),
            "authorization: Bearer [redacted]"
        );
        // 普通短串不误伤（sk- 后不足 5 个密钥字符）。
        assert_eq!(redact("sk-12"), "sk-12");
    }

    #[test]
    fn error_payload_serializes_kind_and_reason() {
        let payload: SecretErrorPayload =
            SecretError::unavailable(UnavailableReason::Locked, "x").into();
        let json = serde_json::to_string(&payload).unwrap();
        assert!(json.contains("\"kind\":\"unavailable\""));
        assert!(json.contains("\"reason\":\"locked\""));
        assert!(json.contains("\"recoverable\":true"));
    }

    #[test]
    fn map_keyring_no_entry_is_not_found() {
        let err = map_keyring_error(keyring::Error::NoEntry);
        assert_eq!(err.kind, SecretErrorKind::NotFound);
    }
}
