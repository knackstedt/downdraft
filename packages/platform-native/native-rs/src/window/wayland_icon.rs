use std::fs::File;
use std::io::Write;
use std::os::fd::AsFd;

use raw_window_handle::{HasDisplayHandle, RawDisplayHandle};
use wayland_backend::client::{Backend, ObjectId};
use wayland_client::globals::{self, GlobalListContents};
use wayland_client::protocol::{wl_buffer, wl_registry, wl_shm, wl_shm_pool};
use wayland_client::{delegate_noop, Connection, Dispatch, Proxy, QueueHandle};
use wayland_protocols::xdg::shell::client::xdg_toplevel;
use wayland_protocols::xdg::toplevel_icon::v1::client::xdg_toplevel_icon_manager_v1::XdgToplevelIconManagerV1;
use wayland_protocols::xdg::toplevel_icon::v1::client::xdg_toplevel_icon_v1::XdgToplevelIconV1;
use winit::platform::wayland::WindowExtWayland;
use winit::window::Window;

struct State;

impl Dispatch<wl_registry::WlRegistry, GlobalListContents> for State {
    fn event(
        _: &mut Self,
        _: &wl_registry::WlRegistry,
        _: wl_registry::Event,
        _: &GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

delegate_noop!(State: ignore XdgToplevelIconManagerV1);
delegate_noop!(State: ignore XdgToplevelIconV1);
delegate_noop!(State: ignore wl_shm::WlShm);
delegate_noop!(State: ignore wl_shm_pool::WlShmPool);
delegate_noop!(State: ignore wl_buffer::WlBuffer);

pub fn set_toplevel_icon(
    window: &dyn Window,
    rgba: &[u8],
    width: u32,
    height: u32,
) -> Result<bool, String> {
    let display = window.display_handle().map_err(|e| e.to_string())?;
    let RawDisplayHandle::Wayland(display) = display.as_raw() else {
        return Ok(false);
    };
    let Some(toplevel_ptr) = window.xdg_toplevel() else {
        return Ok(false);
    };
    let (side, pixels) = encode_argb_premultiplied(rgba, width, height)?;

    let backend = unsafe { Backend::from_foreign_display(display.display.as_ptr().cast()) };
    let connection = Connection::from_backend(backend);
    let toplevel_id = unsafe {
        ObjectId::from_ptr(
            xdg_toplevel::XdgToplevel::interface(),
            toplevel_ptr.as_ptr().cast(),
        )
    }
    .map_err(|e| e.to_string())?;
    let toplevel =
        xdg_toplevel::XdgToplevel::from_id(&connection, toplevel_id).map_err(|e| e.to_string())?;
    let (globals, queue) =
        globals::registry_queue_init::<State>(&connection).map_err(|e| e.to_string())?;
    let qh = queue.handle();

    let result = (|| {
        let manager: XdgToplevelIconManagerV1 = match globals.bind(&qh, 1..=1, ()) {
            Ok(manager) => manager,
            Err(_) => return Ok(false),
        };
        let result = (|| {
            let shm: wl_shm::WlShm = globals.bind(&qh, 1..=2, ()).map_err(|e| e.to_string())?;
            let result = write_icon(&manager, &shm, &toplevel, &qh, side, &pixels);
            if shm.version() >= 2 {
                shm.release();
            }
            result
        })();
        manager.destroy();
        result
    })();

    globals.destroy();
    let flushed = connection.flush().map_err(|e| e.to_string());
    let requested = result?;
    flushed?;
    Ok(requested)
}

fn write_icon(
    manager: &XdgToplevelIconManagerV1,
    shm: &wl_shm::WlShm,
    toplevel: &xdg_toplevel::XdgToplevel,
    qh: &QueueHandle<State>,
    side: u32,
    pixels: &[u8],
) -> Result<bool, String> {
    let stride = side * 4;
    let size = stride * side;
    let fd = rustix::fs::memfd_create("downdraft-window-icon", rustix::fs::MemfdFlags::CLOEXEC)
        .map_err(|e| e.to_string())?;
    let mut file = File::from(fd);
    file.write_all(pixels).map_err(|e| e.to_string())?;
    let pool = shm.create_pool(file.as_fd(), size as i32, qh, ());
    let buffer = pool.create_buffer(
        0,
        side as i32,
        side as i32,
        stride as i32,
        wl_shm::Format::Argb8888,
        qh,
        (),
    );
    let icon = manager.create_icon(qh, ());
    icon.add_buffer(&buffer, 1);
    manager.set_icon(toplevel, Some(&icon));
    icon.destroy();
    buffer.destroy();
    pool.destroy();
    Ok(true)
}

fn encode_argb_premultiplied(
    rgba: &[u8],
    width: u32,
    height: u32,
) -> Result<(u32, Vec<u8>), String> {
    if width == 0 || height == 0 || width.max(height) > 2048 {
        return Err("icon dimensions must be between 1 and 2048 pixels".into());
    }
    if rgba.len() != (width * height * 4) as usize {
        return Err("icon rgba length does not match its dimensions".into());
    }
    let side = width.max(height);
    let mut out = vec![0u8; (side * side * 4) as usize];
    let x_offset = (side - width) / 2;
    let y_offset = (side - height) / 2;
    for (index, px) in rgba.chunks_exact(4).enumerate() {
        let x = index as u32 % width + x_offset;
        let y = index as u32 / width + y_offset;
        let offset = ((y * side + x) * 4) as usize;
        let alpha = px[3] as u32;
        let r = (px[0] as u32 * alpha + 127) / 255;
        let g = (px[1] as u32 * alpha + 127) / 255;
        let b = (px[2] as u32 * alpha + 127) / 255;
        let argb = (alpha << 24) | (r << 16) | (g << 8) | b;
        out[offset..offset + 4].copy_from_slice(&argb.to_le_bytes());
    }
    Ok((side, out))
}

#[cfg(test)]
mod tests {
    use super::encode_argb_premultiplied;

    #[test]
    fn argb_encoder_premultiplies_and_centers() {
        let (side, out) = encode_argb_premultiplied(&[200, 100, 50, 128], 1, 1).unwrap();
        assert_eq!(side, 1);
        let px = u32::from_le_bytes(out[..4].try_into().unwrap());
        assert_eq!(px, 0x80643219);
    }

    #[test]
    fn argb_encoder_pads_rectangular_icons_to_square() {
        let px = [10, 20, 30, 255];
        let (side, out) = encode_argb_premultiplied(&px.repeat(3), 1, 3).unwrap();
        assert_eq!(side, 3);
        assert_eq!(&out[0..4], &[0, 0, 0, 0]);
        let middle = u32::from_le_bytes(out[16..20].try_into().unwrap());
        assert_eq!(middle, 0xff0a141e);
    }

    #[test]
    fn argb_encoder_rejects_bad_input() {
        assert!(encode_argb_premultiplied(&[], 0, 1).is_err());
        assert!(encode_argb_premultiplied(&[0, 0, 0], 1, 1).is_err());
    }
}
