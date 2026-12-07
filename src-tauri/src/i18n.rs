//! Backend message rendering. CONTRACT.md §3.2.0.
//!
//! CONTRACT.md §3.2 says a failed command returns a sentence shown straight to
//! the user. If those sentences are always English, a Chinese UI goes bilingual
//! at exactly the moment comprehension matters most — when something broke.
//!
//! Translation lives here, at the IPC boundary, rather than in `orp-core`.
//! `orp-core` is a library and `orp-cli` is a headless tool: one predictable
//! language in logs is the right answer there, and threading a locale through
//! the proxy hot path to spell an error differently would be absurd.
//!
//! Both languages sit on adjacent lines on purpose. A translation table you can
//! read side by side is one you can proof-read; two files you have to diff is
//! one that quietly drifts.

use orp_core::Language;

/// Everything `src-tauri` can say to a user.
///
/// An enum rather than free-form strings so that adding a message forces you to
/// write both languages — a `match` arm that only handles one will not compile.
pub enum M<'a> {
    UnknownSetting(&'a str),
    PatchNotObject,
    InvalidSettings(&'a str),
    PortReserved(u16),
    RetryMaxZero,
    CreditsConcurrencyZero,
    CreditsConcurrencyHigh,
    AuthFailureThresholdRange,
    UpstreamBaseScheme,
    UpstreamBaseEndsInV1,
    DeepSeekUpstreamBaseScheme,
    DeepSeekUpstreamBaseHasApiSuffix,
    ProxyApiKeyInvalid,
    ClaudeProbeModelInvalid,
    OpenRouterProbeModelInvalid,
    DataDirFailed(&'a str),
    SettingsSerialiseFailed(&'a str),
    SettingsWriteFailed(&'a str),
    ProxyStartFailed(&'a str),
    ClipboardFailed(&'a str),
    CustomPoolInvalidSlug(&'a str),
    CustomPoolAlreadyExists(&'a str),
    CustomPoolNotFound(&'a str),
    CustomPoolDisplayNameEmpty,
    CustomPoolBaseUrlEmpty,
    CustomPoolBaseUrlScheme,
    CustomPoolBaseUrlMissingHost,
    CustomPoolBaseUrlInvalid(&'a str),
    CustomPoolLivenessModelRequired,
    TrayOpen,
    TrayStart,
    TrayStop,
    TrayQuit,
    MenuCheckUpdates,
    MenuSettings,
}

pub fn t(lang: Language, m: M<'_>) -> String {
    let zh = matches!(lang, Language::ZhCn);
    match m {
        M::UnknownSetting(k) if zh => format!("没有这个设置项：{k}"),
        M::UnknownSetting(k) => format!("unknown setting: {k}"),

        M::PatchNotObject if zh => "设置补丁必须是一个对象".into(),
        M::PatchNotObject => "the settings patch must be an object".into(),

        M::InvalidSettings(e) if zh => format!("设置无效：{e}"),
        M::InvalidSettings(e) => format!("invalid settings: {e}"),

        // Ports below 1024 need root on macOS, so offering one would be
        // offering a setting that cannot work.
        M::PortReserved(p) if zh => format!("端口 {p} 是保留端口，请在 1024–65535 之间选一个"),
        M::PortReserved(p) => {
            format!("port {p} is reserved; choose something between 1024 and 65535")
        }

        M::RetryMaxZero if zh => "retryMax 是总尝试次数，所以至少要是 1".into(),
        M::RetryMaxZero => {
            "retryMax is the total number of attempts, so it must be at least 1".into()
        }

        M::AuthFailureThresholdRange if zh => "认证失败阈值需在 1 到 10 之间".into(),
        M::AuthFailureThresholdRange => "authFailureThreshold must be between 1 and 10".into(),
        M::CreditsConcurrencyZero if zh => "检测并发至少为 1".into(),
        M::CreditsConcurrencyZero => "creditsConcurrency must be at least 1".into(),

        M::CreditsConcurrencyHigh if zh => "检测并发上限是 50，再高容易被供应商上游限流".into(),
        M::CreditsConcurrencyHigh => {
            "creditsConcurrency max is 50 — higher values just get rate-limited".into()
        }

        M::UpstreamBaseScheme if zh => "上游地址必须以 http:// 或 https:// 开头".into(),
        M::UpstreamBaseScheme => "upstreamBase must start with http:// or https://".into(),

        // CONTRACT.md §1's most common misconfiguration, refused at the setting
        // rather than showing up later as a wall of 404s.
        M::UpstreamBaseEndsInV1 if zh => {
            "上游地址结尾不能是 /v1 —— 代理会自己补 /v1/...，所以填 https://openrouter.ai/api"
                .into()
        }
        M::UpstreamBaseEndsInV1 => "upstreamBase must not end in /v1 — the proxy appends /v1/... \
             itself, so use https://openrouter.ai/api"
            .into(),

        M::DeepSeekUpstreamBaseScheme if zh => {
            "DeepSeek 上游地址必须以 http:// 或 https:// 开头".into()
        }
        M::DeepSeekUpstreamBaseScheme => {
            "deepseekUpstreamBase must start with http:// or https://".into()
        }

        M::DeepSeekUpstreamBaseHasApiSuffix if zh => {
            "DeepSeek 上游地址请填写根地址 https://api.deepseek.com，不要加 /v1 或 /anthropic"
                .into()
        }
        M::DeepSeekUpstreamBaseHasApiSuffix => {
            "deepseekUpstreamBase must be the root URL without /v1 or /anthropic; use \
             https://api.deepseek.com"
                .into()
        }

        M::ProxyApiKeyInvalid if zh => {
            "代理访问密钥留空可关闭鉴权；启用时必须为 8–128 位，只能包含字母、数字和 . _ ~ + / = -"
                .into()
        }
        M::ProxyApiKeyInvalid => {
            "proxyApiKey may be empty to disable authentication; otherwise use 8–128 letters, \
             numbers, or . _ ~ + / = -"
                .into()
        }

        M::ClaudeProbeModelInvalid if zh => {
            "Claude 检测模型必须是 anthropic/claude- 开头的标准模型 ID".into()
        }
        M::ClaudeProbeModelInvalid => {
            "claudeProbeModel must be a standard model id starting with anthropic/claude-".into()
        }

        M::OpenRouterProbeModelInvalid if zh => {
            "OpenRouter 通用检测模型留空可关闭；填写时必须是合法的 vendor/model 格式（如 openai/gpt-4o-mini 或带 :free 后缀）".into()
        }
        M::OpenRouterProbeModelInvalid => {
            "openrouterProbeModel may be empty to disable; otherwise use a valid vendor/model id (for example openai/gpt-4o-mini or :free)".into()
        }

        M::DataDirFailed(e) if zh => format!("无法创建数据目录：{e}"),
        M::DataDirFailed(e) => format!("could not create the data directory: {e}"),

        M::SettingsSerialiseFailed(e) if zh => format!("无法序列化设置：{e}"),
        M::SettingsSerialiseFailed(e) => format!("could not serialise the settings: {e}"),

        M::SettingsWriteFailed(e) if zh => format!("无法写入设置文件：{e}"),
        M::SettingsWriteFailed(e) => format!("could not write the settings file: {e}"),

        M::ProxyStartFailed(e) if zh => format!("代理启动失败：{e}"),
        M::ProxyStartFailed(e) => format!("could not start the proxy: {e}"),

        M::ClipboardFailed(e) if zh => format!("无法写入剪贴板：{e}"),
        M::ClipboardFailed(e) => format!("could not write to the clipboard: {e}"),

        M::CustomPoolInvalidSlug(slug) if zh => format!(
            "自定义池 slug 无效（{slug}）：仅支持小写字母、数字和连字符，须以字母或数字开头，长度 1–32 位"
        ),
        M::CustomPoolInvalidSlug(slug) => format!(
            "invalid custom pool slug \"{slug}\": use 1–32 lowercase letters, digits, or hyphens starting with a letter or digit"
        ),

        M::CustomPoolAlreadyExists(slug) if zh => {
            format!("自定义池“{slug}”已存在，请换一个 slug")
        }
        M::CustomPoolAlreadyExists(slug) => format!("custom pool \"{slug}\" already exists"),

        M::CustomPoolNotFound(slug) if zh => format!("未找到自定义池“{slug}”"),
        M::CustomPoolNotFound(slug) => format!("custom pool \"{slug}\" not found"),

        M::CustomPoolDisplayNameEmpty if zh => "自定义池名称不能为空".into(),
        M::CustomPoolDisplayNameEmpty => "custom pool display name cannot be empty".into(),

        M::CustomPoolBaseUrlEmpty if zh => "自定义池上游地址不能为空".into(),
        M::CustomPoolBaseUrlEmpty => "custom pool base URL cannot be empty".into(),

        M::CustomPoolBaseUrlScheme if zh => {
            "自定义池上游地址必须以 http:// 或 https:// 开头".into()
        }
        M::CustomPoolBaseUrlScheme => {
            "custom pool base URL must start with http:// or https://".into()
        }

        M::CustomPoolBaseUrlMissingHost if zh => "自定义池上游地址缺少有效主机名".into(),
        M::CustomPoolBaseUrlMissingHost => "custom pool base URL is missing a valid host".into(),

        M::CustomPoolBaseUrlInvalid(detail) if zh => format!("自定义池上游地址无效：{detail}"),
        M::CustomPoolBaseUrlInvalid(detail) => format!("invalid custom pool base URL: {detail}"),

        M::CustomPoolLivenessModelRequired if zh => {
            "选择单 Token 探活模式时必须填写探活模型 ID".into()
        }
        M::CustomPoolLivenessModelRequired => {
            "a liveness model ID is required when livenessMode is oneTokenModel".into()
        }

        M::TrayOpen if zh => "打开 Keypool".into(),
        M::TrayOpen => "Open Keypool".into(),
        M::TrayStart if zh => "启动代理".into(),
        M::TrayStart => "Start proxy".into(),
        M::TrayStop if zh => "停止代理".into(),
        M::TrayStop => "Stop proxy".into(),
        M::TrayQuit if zh => "退出".into(),
        M::TrayQuit => "Quit".into(),
        M::MenuCheckUpdates if zh => "检查更新…".into(),
        M::MenuCheckUpdates => "Check for Updates…".into(),
        M::MenuSettings if zh => "设置…".into(),
        M::MenuSettings => "Settings…".into(),
    }
}

/// Maps well-known custom pool `orp_core::Error::Config` messages from
/// `Store::custom_pools_*` into localized user-facing sentences.
fn translate_custom_pool_config_error(lang: Language, msg: &str) -> Option<String> {
    if let Some(rest) = msg.strip_prefix("invalid custom pool slug ") {
        let slug = rest
            .split_once(':')
            .map(|(raw, _)| raw.trim_matches('"'))
            .unwrap_or("");
        return Some(t(lang, M::CustomPoolInvalidSlug(slug)));
    }
    if let Some(rest) = msg.strip_prefix("custom pool `") {
        if let Some(slug) = rest.strip_suffix("` already exists") {
            return Some(t(lang, M::CustomPoolAlreadyExists(slug)));
        }
        if let Some(slug) = rest.strip_suffix("` not found") {
            return Some(t(lang, M::CustomPoolNotFound(slug)));
        }
    }
    if msg == "custom pool displayName cannot be empty" {
        return Some(t(lang, M::CustomPoolDisplayNameEmpty));
    }
    if msg == "custom pool baseUrl cannot be empty" {
        return Some(t(lang, M::CustomPoolBaseUrlEmpty));
    }
    if msg.starts_with("custom pool baseUrl must use http or https") {
        return Some(t(lang, M::CustomPoolBaseUrlScheme));
    }
    if msg.starts_with("custom pool baseUrl ") && msg.ends_with(" is missing a host") {
        return Some(t(lang, M::CustomPoolBaseUrlMissingHost));
    }
    if let Some(detail) = msg.strip_prefix("invalid custom pool baseUrl ") {
        return Some(t(lang, M::CustomPoolBaseUrlInvalid(detail)));
    }
    if msg == "livenessModel is required when livenessMode is oneTokenModel" {
        return Some(t(lang, M::CustomPoolLivenessModelRequired));
    }
    None
}

/// Renders an `orp_core::Error` in the user's language.
///
/// The variants carrying an opaque inner error (`Upstream`, `Db`, `Other`) keep
/// that inner text verbatim — it comes from reqwest or sqlite and translating it
/// is neither possible nor useful. The framing sentence around it is what the
/// user reads first, and that is worth translating.
pub fn core_error(lang: Language, e: &orp_core::Error) -> String {
    use orp_core::Error as E;
    let zh = matches!(lang, Language::ZhCn);
    match e {
        E::NoUsableKey { total } if zh => {
            format!("没有可用的 key：池里 {total} 个全部处于冷却或已停用")
        }
        E::UpstreamExhausted { attempts, last } if zh => {
            format!("试了 {attempts} 次仍然失败，最后一次：{last}")
        }
        E::Upstream(inner) if zh => format!("连接上游失败：{inner}"),
        E::Db(inner) if zh => format!("数据库错误：{inner}"),
        E::Config(msg) => {
            if let Some(translated) = translate_custom_pool_config_error(lang, msg) {
                return translated;
            }
            if zh {
                format!("配置有误：{msg}")
            } else {
                e.to_string()
            }
        }
        E::Other(inner) if zh => inner.to_string(),
        // English is `Error`'s own `Display`, which is already written as
        // sentences for exactly this purpose.
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_languages_render_and_differ() {
        let zh = t(Language::ZhCn, M::PortReserved(80));
        let en = t(Language::En, M::PortReserved(80));
        assert!(zh.contains("80") && en.contains("80"));
        assert_ne!(zh, en, "a message that renders identically is untranslated");
    }

    /// The opaque inner text must survive translation: it is the only part that
    /// says what actually went wrong.
    #[test]
    fn inner_error_text_is_preserved() {
        let e = orp_core::Error::Config("port 99999 out of range".into());
        assert!(core_error(Language::ZhCn, &e).contains("port 99999 out of range"));
        assert!(core_error(Language::En, &e).contains("port 99999 out of range"));
    }

    #[test]
    fn no_usable_key_reports_the_pool_size_in_both() {
        let e = orp_core::Error::NoUsableKey { total: 12 };
        assert!(core_error(Language::ZhCn, &e).contains("12"));
        assert!(core_error(Language::En, &e).contains("12"));
    }

    #[test]
    fn custom_pool_config_errors_translate_in_both_languages() {
        let cases = [
            orp_core::Error::Config(
                "invalid custom pool slug \"Bad_Slug\": must match ^[a-z0-9][a-z0-9-]{0,31}$"
                    .into(),
            ),
            orp_core::Error::Config("custom pool `my-relay` already exists".into()),
            orp_core::Error::Config("custom pool `missing` not found".into()),
            orp_core::Error::Config("custom pool displayName cannot be empty".into()),
            orp_core::Error::Config("custom pool baseUrl cannot be empty".into()),
            orp_core::Error::Config(
                "custom pool baseUrl must use http or https (got \"ftp\")".into(),
            ),
            orp_core::Error::Config("custom pool baseUrl \"http://\" is missing a host".into()),
            orp_core::Error::Config("invalid custom pool baseUrl \"not a url\": parse err".into()),
            orp_core::Error::Config(
                "livenessModel is required when livenessMode is oneTokenModel".into(),
            ),
        ];

        for err in &cases {
            let zh = core_error(Language::ZhCn, err);
            let en = core_error(Language::En, err);
            assert_ne!(zh, en, "expected distinct zh/en translations for {err}");
            assert!(
                !zh.starts_with("配置有误："),
                "expected specific zh translation for {err}, got: {zh}"
            );
        }
        assert!(core_error(Language::ZhCn, &cases[1]).contains("my-relay"));
        assert!(core_error(Language::En, &cases[1]).contains("my-relay"));
        assert!(core_error(Language::ZhCn, &cases[2]).contains("missing"));
        assert!(core_error(Language::En, &cases[2]).contains("missing"));
    }
}
