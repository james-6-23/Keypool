//! Public upstream model catalogue retrieval (no pooled key required).

use std::time::Duration;

use serde::Deserialize;

use crate::types::OpenRouterModel;
use crate::Result;

#[derive(Debug, Deserialize)]
struct ModelsResponse {
    data: Vec<OpenRouterModel>,
}

/// Fetch OpenRouter's public model catalogue without sending any pooled API key.
pub async fn list_openrouter_models(
    http: &reqwest::Client,
    upstream_base: &str,
) -> Result<Vec<OpenRouterModel>> {
    let url = format!("{}/v1/models", upstream_base.trim_end_matches('/'));
    let response = http
        .get(url)
        .header("accept", "application/json")
        .timeout(Duration::from_secs(20))
        .send()
        .await?
        .error_for_status()?;
    Ok(response.json::<ModelsResponse>().await?.data)
}
