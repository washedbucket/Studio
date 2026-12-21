//! Serves the interface through the profile folder (see `extras::profile`): a file under the profile's
//! `ui/<app>/` replaces the bundled one, mod scripts and styles are served under `/__profile/mods/`, and every page
//! gets the mod tags, so the installed app changes by editing files instead of rebuilding it. `js/flavor.js` tells
//! the interface which build this is.

use extras::profile;

/// What the page gets for `path`: the profile's file when it has one, the mod tags added to every page.
pub fn get(app: &str, path: &str, bundled: Option<Vec<u8>>) -> Option<Vec<u8>> {
    let path = format!("/{}", path.trim_start_matches('/'));
    if path == "/js/flavor.js" {
        return Some(flavor_script().into_bytes());
    }
    let page = path.ends_with(".html");
    let bytes = match profile::asset(app, &path) {
        Some(bytes) => bytes,
        None => bundled?,
    };
    Some(if page { profile::inject(app, &bytes).unwrap_or(bytes) } else { bytes })
}

/// The app a single-app build opens, set when it is compiled: `CASCADE_STUDIO_APP=photo` builds Cascade Photo, which
/// shows only the Photo app. Unset, the build is the whole Studio.
pub const SINGLE_APP: Option<&str> = option_env!("CASCADE_STUDIO_APP");

/// The app a single-app binary was started as; it wins over [`SINGLE_APP`].
pub static ONLY: std::sync::OnceLock<&'static str> = std::sync::OnceLock::new();

/// `js/flavor.js` for this build: whether AI is in it and which single app it is, if any.
fn flavor_script() -> String {
    let app = ONLY
        .get()
        .copied()
        .or(SINGLE_APP)
        .filter(|a| !a.is_empty() && a.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
        .map_or("null".to_string(), |a| format!("\"{a}\""));
    format!("window.CASCADE_AI = {};\nwindow.CASCADE_STUDIO_APP = {app};\n", cfg!(feature = "ai"))
}
