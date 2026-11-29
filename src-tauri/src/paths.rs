//! Where things live.
//!
//! * env dir: private Python, Manim, TinyTeX (~600 MB). Must contain no spaces or
//!   accented letters, because LaTeX breaks on them (think C:\Users\Krisztián).
//! * projects: the user's animations, in Documents/Manim AI/Projektek (visible, easy to back up).

use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::{AppHandle, Manager};

fn home() -> PathBuf {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).unwrap_or_default()
}

#[allow(dead_code)]
fn ascii_safe(p: &Path) -> bool {
    p.to_string_lossy().chars().all(|c| c.is_ascii_graphic())
}

pub fn env_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let p = PathBuf::from(local).join("ManimAI");
            if ascii_safe(&p) {
                return p;
            }
        }
        let pd = std::env::var_os("ProgramData").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"));
        pd.join("ManimAI")
    }
    #[cfg(target_os = "macos")]
    {
        let p = home().join("Library").join("ManimAI");
        if ascii_safe(&p) { p } else { PathBuf::from("/Users/Shared/ManimAI") }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        home().join(".local").join("share").join("manim-ai")
    }
}

pub fn env_file() -> PathBuf {
    env_dir().join("env.json")
}

pub fn venv_python() -> PathBuf {
    let venv = env_dir().join("venv");
    if cfg!(windows) { venv.join("Scripts").join("python.exe") } else { venv.join("bin").join("python") }
}

/// The uv sidecar, shipped next to the app's executable (Tauri `externalBin`).
pub fn uv() -> PathBuf {
    let exe = std::env::current_exe().unwrap_or_default();
    exe.parent().unwrap_or(Path::new(".")).join(format!("uv{}", std::env::consts::EXE_SUFFIX))
}

pub fn app_home(app: &AppHandle) -> PathBuf {
    app.path().document_dir().unwrap_or_else(|_| home()).join("Manim AI")
}

/// The bundled engine source (Tauri `resources`).
pub fn engine_resource(app: &AppHandle) -> PathBuf {
    app.path().resource_dir().unwrap_or_default().join("engine")
}

/// A command with the environment every uv / Python process of ours needs.
pub fn python_command(app: &AppHandle, program: &Path, tex_bin: Option<&str>) -> Command {
    let mut cmd = Command::new(program);
    let mut path = std::env::var_os("PATH").unwrap_or_default();
    if let Some(bin) = tex_bin {
        let mut parts = vec![PathBuf::from(bin)];
        parts.extend(std::env::split_paths(&path));
        path = std::env::join_paths(parts).unwrap_or(path);
    }
    let dir = env_dir();
    cmd.env("PATH", path)
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUNBUFFERED", "1")
        .env("PYTHONNOUSERSITE", "1")
        .env("UV_PYTHON_INSTALL_DIR", dir.join("python"))
        .env("UV_CACHE_DIR", dir.join("cache"))
        .env("UV_LINK_MODE", "copy")
        .env("MANIM_AGENT_TEX_DIR", dir.join("texcache"))
        .env("MANIM_AGENT_HOME", app_home(app));
    no_window(&mut cmd);
    cmd
}

#[cfg(windows)]
pub fn no_window(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
}
#[cfg(not(windows))]
pub fn no_window(_cmd: &mut Command) {}
