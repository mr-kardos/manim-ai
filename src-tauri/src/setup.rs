//! First-run setup: installs a private Python + Manim + TinyTeX, then proves it works.
//!
//! Steps (each reported to the window as a `setup-progress` event):
//!   python   – uv downloads a standalone Python 3.12 and makes a virtual environment
//!   packages – the bundled engine (and with it Manim) is installed into that environment
//!   tex      – TinyTeX + the LaTeX packages Manim needs (engine's setup_tex module)
//!   test     – a tiny scene with text and a formula is rendered
//!
//! When only the app was updated, just `packages` and `test` run again.

use crate::paths;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use tauri::{AppHandle, Emitter};

const SCHEMA: u32 = 1;

#[derive(Serialize, Deserialize, Default, Clone)]
pub struct EnvInfo {
    pub schema: u32,
    pub app_version: String,
    pub tex_bin: Option<String>,
}

pub fn read_env() -> Option<EnvInfo> {
    let text = std::fs::read_to_string(paths::env_file()).ok()?;
    serde_json::from_str(&text).ok()
}

#[derive(Serialize)]
pub struct EnvStatus {
    /// Everything installed and tested.
    ready: bool,
    /// Installed, but by an older app version: only the engine needs a refresh.
    engine_outdated: bool,
    env_dir: String,
    projects_dir: String,
}

#[tauri::command]
pub fn env_status(app: AppHandle) -> EnvStatus {
    let info = read_env();
    let installed = info.as_ref().map(|i| i.schema == SCHEMA).unwrap_or(false) && paths::venv_python().exists();
    let outdated = installed && info.map(|i| i.app_version != app.package_info().version.to_string()).unwrap_or(false);
    EnvStatus {
        ready: installed && !outdated,
        engine_outdated: outdated,
        env_dir: paths::env_dir().to_string_lossy().into(),
        projects_dir: paths::app_home(&app).join("Projektek").to_string_lossy().into(),
    }
}

#[derive(Serialize, Clone)]
struct Progress<'a> {
    step: &'a str,
    /// "running" | "done" | "error" | "log"
    state: &'a str,
    msg: Option<String>,
    pct: Option<f64>,
}

fn report(app: &AppHandle, step: &str, state: &str, msg: Option<String>, pct: Option<f64>) {
    let _ = app.emit("setup-progress", Progress { step, state, msg, pct });
}

/// Runs a command, forwarding every output line to `on_line`. Returns the last lines on failure.
fn run(mut cmd: Command, mut on_line: impl FnMut(&str)) -> Result<(), String> {
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped()).stdin(Stdio::null());
    let mut child = cmd.spawn().map_err(|e| format!("Nem sikerült elindítani: {e}"))?;
    let (tx, rx) = mpsc::channel::<String>();
    let out = child.stdout.take().unwrap();
    let err = child.stderr.take().unwrap();
    let tx2 = tx.clone();
    let t1 = std::thread::spawn(move || {
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            let _ = tx.send(line);
        }
    });
    let t2 = std::thread::spawn(move || {
        for line in BufReader::new(err).lines().map_while(Result::ok) {
            let _ = tx2.send(line);
        }
    });
    let mut tail: Vec<String> = Vec::new();
    for line in rx {
        on_line(&line);
        tail.push(line);
        if tail.len() > 30 {
            tail.remove(0);
        }
    }
    let _ = (t1.join(), t2.join());
    let status = child.wait().map_err(|e| e.to_string())?;
    if status.success() { Ok(()) } else { Err(tail.join("\n")) }
}

fn copy_dir(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let name = entry.file_name();
        if name == "__pycache__" {
            continue;
        }
        let target = dst.join(&name);
        if entry.file_type()?.is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else {
            std::fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

fn install(app: &AppHandle, full: bool) -> Result<(), String> {
    let env = paths::env_dir();
    std::fs::create_dir_all(&env).map_err(|e| format!("Nem hozható létre: {} ({e})", env.display()))?;
    let uv = paths::uv();
    if !uv.exists() {
        return Err(format!("A telepítő hiányos: nem található a uv ({})", uv.display()));
    }
    let python = paths::venv_python();
    let mut info = read_env().unwrap_or_default();
    let full = full || !python.exists() || info.schema != SCHEMA;

    // 1. Python
    if full {
        report(app, "python", "running", Some("Python letöltése…".into()), None);
        let mut cmd = paths::python_command(app, &uv, None);
        cmd.args(["python", "install", "3.12"]);
        run(cmd, |l| report(app, "python", "log", Some(l.into()), None))?;
        let mut cmd = paths::python_command(app, &uv, None);
        cmd.arg("venv").arg(env.join("venv"))
            .args(["--python", "3.12", "--managed-python", "--clear"]);
        run(cmd, |l| report(app, "python", "log", Some(l.into()), None))?;
        report(app, "python", "done", None, None);
    }

    // 2. Engine + Manim (copied out of the app bundle first: building writes into the source folder)
    report(app, "packages", "running", Some("Manim és a motor telepítése…".into()), None);
    let src = env.join("engine-src");
    let _ = std::fs::remove_dir_all(&src);
    copy_dir(&paths::engine_resource(app), &src).map_err(|e| format!("A motor másolása nem sikerült: {e}"))?;
    let mut cmd = paths::python_command(app, &uv, None);
    // --reinstall-package: the engine's own version number rarely changes, so without it uv
    // may keep the old engine files. Manim and the other dependencies stay cached.
    cmd.args(["pip", "install", "--reinstall-package", "manim-agent", "--refresh-package", "manim-agent", "--python"])
        .arg(&python).arg(&src);
    run(cmd, |l| report(app, "packages", "log", Some(l.into()), None))?;
    report(app, "packages", "done", None, None);

    // 3. LaTeX – runs on every install and update: it checks which files are missing first
    // (about a second when none are), so new LaTeX packages added in an update arrive automatically.
    {
        report(app, "tex", "running", Some("LaTeX telepítése…".into()), None);
        let mut cmd = paths::python_command(app, &python, None);
        cmd.args(["-m", "manim_agent.setup_tex", "--dest"]).arg(&env);
        let mut result: Option<Value> = None;
        let outcome = run(cmd, |l| match serde_json::from_str::<Value>(l) {
            Ok(v) if v["type"] == "progress" => report(app, "tex", "running", v["msg"].as_str().map(Into::into), v["pct"].as_f64()),
            Ok(v) if v["type"] == "log" => report(app, "tex", "log", v["msg"].as_str().map(Into::into), None),
            Ok(v) if v["type"] == "result" => result = Some(v),
            _ => report(app, "tex", "log", Some(l.into()), None),
        });
        match result {
            Some(v) if v["ok"] == true => info.tex_bin = v["tex_bin"].as_str().map(Into::into),
            Some(v) => return Err(v["error"].as_str().unwrap_or("LaTeX setup failed").into()),
            None => return Err(outcome.err().unwrap_or_else(|| "LaTeX setup failed".into())),
        }
        report(app, "tex", "done", None, None);
    }

    // 4. Self-test
    report(app, "test", "running", Some("Próba-animáció készítése…".into()), None);
    let mut cmd = paths::python_command(app, &python, info.tex_bin.as_deref());
    cmd.args(["-m", "manim_agent.selftest", "--dir"]).arg(env.join("selftest"));
    let mut result: Option<Value> = None;
    let outcome = run(cmd, |l| match serde_json::from_str::<Value>(l) {
        Ok(v) if v["type"] == "result" => result = Some(v),
        _ => report(app, "test", "log", Some(l.into()), None),
    });
    match result {
        Some(v) if v["ok"] == true => {}
        Some(v) => return Err(format!("A próba-animáció nem sikerült:\n{}", v["error"].as_str().unwrap_or(""))),
        None => return Err(outcome.err().unwrap_or_else(|| "A próba-animáció nem sikerült".into())),
    }
    report(app, "test", "done", None, None);

    info.schema = SCHEMA;
    info.app_version = app.package_info().version.to_string();
    let json = serde_json::to_string_pretty(&info).unwrap_or_default();
    std::fs::write(paths::env_file(), json).map_err(|e| e.to_string())?;
    Ok(())
}

/// `full`: reinstall everything (repair); otherwise only what is missing or outdated.
#[tauri::command]
pub async fn env_install(app: AppHandle, full: bool) -> Result<(), String> {
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || install(&handle, full))
        .await
        .map_err(|e| e.to_string())?
        .inspect_err(|e| report(&app, "error", "error", Some(e.clone()), None))
}

/// Deletes the whole environment (Python, Manim, LaTeX). Projects are kept.
#[tauri::command]
pub async fn env_remove(state: tauri::State<'_, crate::agent::AgentProc>) -> Result<(), String> {
    state.stop();
    let dir = paths::env_dir();
    tauri::async_runtime::spawn_blocking(move || std::fs::remove_dir_all(dir))
        .await
        .map_err(|e| e.to_string())?
        .or_else(|e| if e.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(e.to_string()) })
}
