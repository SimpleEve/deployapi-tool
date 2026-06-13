mod secret_store;

use tauri::{
    image::Image,
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    LogicalSize, Manager, PhysicalPosition, Runtime, State, WebviewUrl, WebviewWindowBuilder,
    WindowEvent,
};

use secret_store::{KeyringBackend, ProbeResult, SecretBackend, SecretErrorPayload};

const APP_NAME: &str = "DeployAPI Tool";
const TRAY_WIDTH: f64 = 360.0;
const TRAY_MIN_HEIGHT: f64 = 120.0;
const TRAY_INITIAL_HEIGHT: f64 = 550.0;
const TRAY_MAX_HEIGHT: f64 = 550.0;

/// Tauri-managed 凭据后端。生产为 [`KeyringBackend`]；测试不经此（TS 侧注入内存桥）。
struct SecretStoreState {
    backend: Box<dyn SecretBackend>,
}

// ---- credential-store Tauri command 桥（spec §1.2 / TODO-S2）----
// 明文仅经这些 command 在进程内 IPC 瞬时传输；command 体内不日志、不驻留明文。
// 失败统一返回已脱敏的 SecretErrorPayload（kind + message [+ reason/recoverable]）。

#[tauri::command]
fn secret_store_store(
    state: State<'_, SecretStoreState>,
    namespace: String,
    id: String,
    plaintext: String,
) -> Result<String, SecretErrorPayload> {
    secret_store::store(state.backend.as_ref(), &namespace, &id, &plaintext).map_err(Into::into)
}

#[tauri::command]
fn secret_store_resolve(
    state: State<'_, SecretStoreState>,
    secret_ref: String,
) -> Result<String, SecretErrorPayload> {
    secret_store::resolve(state.backend.as_ref(), &secret_ref).map_err(Into::into)
}

#[tauri::command]
fn secret_store_remove(
    state: State<'_, SecretStoreState>,
    secret_ref: String,
) -> Result<(), SecretErrorPayload> {
    secret_store::remove(state.backend.as_ref(), &secret_ref).map_err(Into::into)
}

#[tauri::command]
fn secret_store_exists(
    state: State<'_, SecretStoreState>,
    secret_ref: String,
) -> Result<bool, SecretErrorPayload> {
    secret_store::exists(state.backend.as_ref(), &secret_ref).map_err(Into::into)
}

#[tauri::command]
fn secret_store_probe(state: State<'_, SecretStoreState>) -> ProbeResult {
    secret_store::probe_availability(state.backend.as_ref())
}

#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    app.exit(0);
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        // 修真机 CORS：newapi-client 真实读路径走 Rust 侧 HTTP（plugin-http），绕过 webview 强制 CORS。
        .plugin(tauri_plugin_http::init())
        // 修设置不持久化：用户设置切片（非密 + secretRef 指针，绝无明文）落盘到 app_data_dir/settings.json。
        .plugin(tauri_plugin_store::Builder::new().build())
        .manage(SecretStoreState {
            backend: Box::new(KeyringBackend),
        })
        .invoke_handler(tauri::generate_handler![
            secret_store_store,
            secret_store_resolve,
            secret_store_remove,
            secret_store_exists,
            secret_store_probe,
            quit_app,
        ])
        .setup(|app| {
            bind_main_close_to_hide(app);
            build_tray_popup(app)?;
            build_tray(app)?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("failed to run DeployAPI Tool desktop shell");
}

fn bind_main_close_to_hide(app: &mut tauri::App) {
    if let Some(main_window) = app.get_webview_window("main") {
        let main_handle = main_window.clone();
        main_window.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = main_handle.hide();
            }
        });
    }
}

fn build_tray_popup(app: &mut tauri::App) -> tauri::Result<()> {
    let tray_window =
        WebviewWindowBuilder::new(app, "tray", WebviewUrl::App("index.html?tray=1".into()))
            .title("DeployAPI Tool Tray")
            .inner_size(TRAY_WIDTH, TRAY_INITIAL_HEIGHT)
            .min_inner_size(TRAY_WIDTH, TRAY_MIN_HEIGHT)
            .max_inner_size(TRAY_WIDTH, TRAY_MAX_HEIGHT)
            .resizable(true)
            .decorations(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .visible(false)
            .build()?;

    // 失焦即自动隐藏（项7）：点击托盘弹窗以外任意位置 → 窗口失焦 → hide。
    // 取代右上角 X 关闭按钮。仅对 tray 窗口生效。
    let tray_handle = tray_window.clone();
    tray_window.on_window_event(move |event| {
        if let WindowEvent::Focused(false) = event {
            let _ = tray_handle.hide();
        }
    });

    Ok(())
}

fn build_tray(app: &mut tauri::App) -> tauri::Result<()> {
    let tray_icon = Image::from_bytes(include_bytes!("../icons/32x32.png"))?;

    TrayIconBuilder::new()
        .tooltip(APP_NAME)
        .icon(tray_icon)
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } => {
                show_main_window(tray.app_handle());
            }
            TrayIconEvent::Click {
                button: MouseButton::Right,
                button_state: MouseButtonState::Up,
                position,
                ..
            } => {
                show_tray_window(tray.app_handle(), position);
            }
            TrayIconEvent::DoubleClick { button: MouseButton::Left, .. } => {
                show_main_window(tray.app_handle());
            }
            _ => {}
        })
        .build(app)?;

    Ok(())
}

fn show_tray_window<R: Runtime>(app: &tauri::AppHandle<R>, position: PhysicalPosition<f64>) {
    if let Some(window) = app.get_webview_window("tray") {
        if window.is_visible().unwrap_or(false) {
            let _ = window.hide();
            return;
        }

        let _ = window.set_size(LogicalSize::new(TRAY_WIDTH, TRAY_INITIAL_HEIGHT));
        let (tray_width, tray_height) = (TRAY_WIDTH, TRAY_INITIAL_HEIGHT);
        let left = (position.x - tray_width + 18.0).max(8.0);
        let top = (position.y - tray_height - 12.0).max(8.0);
        let _ = window.set_position(PhysicalPosition::new(left as i32, top as i32));
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn show_main_window<R: Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}
