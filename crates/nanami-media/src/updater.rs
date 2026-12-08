use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::path::PathBuf;
use std::time::Duration;

#[derive(Clone, Debug)]
pub struct AppUpdaterConfig {
    pub app_name: String,
    pub current_version: String,
    pub latest_tag: String,
    pub exe_asset_name: String,
    pub repo: String,
}

impl AppUpdaterConfig {
    pub fn update_meta_url(&self) -> String {
        format!(
            "https://github.com/{}/releases/download/{}/update.json",
            self.repo, self.latest_tag
        )
    }

    pub fn update_exe_url(&self) -> String {
        format!(
            "https://github.com/{}/releases/download/{}/{}",
            self.repo, self.latest_tag, self.exe_asset_name
        )
    }

    pub fn releases_url(&self) -> String {
        format!(
            "https://github.com/{}/releases/tag/{}",
            self.repo, self.latest_tag
        )
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteUpdateMeta {
    version: String,
    #[serde(default)]
    tag: String,
    #[serde(default)]
    sha256: String,
    #[serde(default)]
    exe_size: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub tag: String,
    pub sha256: String,
    pub exe_size: u64,
    pub download_url: String,
    pub release_url: String,
}

fn parse_semver(raw: &str) -> Option<(u64, u64, u64, u8, u64)> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let without_build = trimmed.split('+').next()?.trim();
    let mut split_pre = without_build.splitn(2, '-');
    let core = split_pre.next()?.trim();
    let pre = split_pre.next().map(str::trim).filter(|s| !s.is_empty());

    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;

    let (is_stable, pre_num) = match pre {
        None => (1u8, 0u64),
        Some(p) => {
            let num = p
                .rsplit(['.', '-', '_'])
                .find_map(|tok| tok.parse::<u64>().ok())
                .unwrap_or(0);
            (0u8, num)
        }
    };
    Some((major, minor, patch, is_stable, pre_num))
}

pub fn is_newer_version(latest: &str, current: &str) -> bool {
    match (parse_semver(latest), parse_semver(current)) {
        (Some(l), Some(c)) => l.cmp(&c) == Ordering::Greater,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::is_newer_version;

    #[test]
    fn semver_handles_rotator_prereleases() {
        assert!(is_newer_version("1.0.0-rotator.27", "1.0.0-rotator.26"));
        assert!(!is_newer_version("1.0.0-rotator.26", "1.0.0-rotator.26"));
        assert!(is_newer_version("1.0.0", "1.0.0-rotator.26"));
        assert!(!is_newer_version("1.0.0-rotator.26", "1.0.0"));
        assert!(is_newer_version("1.1.0-rotator.1", "1.0.0"));
    }
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(data.len() + 72);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }
    h.iter().map(|word| format!("{word:08x}")).collect()
}

pub async fn check_for_update(cfg: &AppUpdaterConfig) -> Result<UpdateCheckResult, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent(format!("{}/{}", cfg.app_name, cfg.current_version))
        .build()
        .map_err(|e| format!("Updater HTTP error: {e}"))?;

    let resp = client
        .get(cfg.update_meta_url())
        .send()
        .await
        .map_err(|e| format!("Could not check updates: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Update server returned HTTP {}", resp.status()));
    }
    let meta: RemoteUpdateMeta = resp
        .json()
        .await
        .map_err(|e| format!("Invalid update metadata: {e}"))?;
    let latest = meta.version.trim().to_string();
    let has_update = is_newer_version(&latest, &cfg.current_version);
    Ok(UpdateCheckResult {
        current_version: cfg.current_version.clone(),
        latest_version: latest,
        has_update,
        tag: if meta.tag.is_empty() {
            cfg.latest_tag.clone()
        } else {
            meta.tag
        },
        sha256: meta.sha256.trim().to_lowercase(),
        exe_size: meta.exe_size,
        download_url: cfg.update_exe_url(),
        release_url: cfg.releases_url(),
    })
}

pub async fn download_verified_installer(
    cfg: &AppUpdaterConfig,
    expected_sha256: &str,
) -> Result<PathBuf, String> {
    if !is_valid_sha256_hex(expected_sha256) {
        return Err("Missing or invalid SHA-256 checksum for installer.".into());
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(180))
        .user_agent(format!("{}/{}", cfg.app_name, cfg.current_version))
        .build()
        .map_err(|e| format!("Download HTTP error: {e}"))?;

    let resp = client
        .get(cfg.update_exe_url())
        .send()
        .await
        .map_err(|e| format!("Failed to download installer: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Installer download returned HTTP {}", resp.status()));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed to read installer bytes: {e}"))?;
    let actual_sha = sha256_hex(&bytes);
    if !actual_sha.eq_ignore_ascii_case(expected_sha256) {
        return Err(format!(
            "Installer SHA-256 mismatch! Expected {expected_sha256}, got {actual_sha}."
        ));
    }
    let dest = std::env::temp_dir().join(&cfg.exe_asset_name);
    std::fs::write(&dest, &bytes).map_err(|e| format!("Could not save installer: {e}"))?;
    Ok(dest)
}

#[cfg(target_os = "windows")]
pub fn launch_installer_and_exit(installer_path: &PathBuf) -> Result<(), String> {
    let exe_path = std::env::current_exe().map_err(|e| e.to_string())?;
    let pid = std::process::id();
    let script = format!(
        "Start-Sleep -Milliseconds 700; \
         try {{ Wait-Process -Id {pid} -Timeout 12 -ErrorAction SilentlyContinue }} catch {{}}; \
         $p = Start-Process -FilePath '{installer}' -ArgumentList '/S' -Wait -PassThru; \
         if ($p.ExitCode -eq 0 -and (Test-Path '{exe}')) {{ Start-Process -FilePath '{exe}' }}",
        pid = pid,
        installer = installer_path.display().to_string().replace('\'', "''"),
        exe = exe_path.display().to_string().replace('\'', "''"),
    );
    std::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &script])
        .spawn()
        .map_err(|e| format!("Could not launch updater helper: {e}"))?;
    Ok(())
}

#[cfg(not(target_os = "windows"))]
pub fn launch_installer_and_exit(_installer_path: &PathBuf) -> Result<(), String> {
    Err("Silent NSIS installer is only supported on Windows.".into())
}
