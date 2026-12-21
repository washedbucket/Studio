//! Starts Cascade Studio. Release builds on Windows run without a console window.

#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

fn main() {
    cascade_studio_app::run();
}
