// Copyright 2026 the Vello Authors and the Parley Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

//! skrifa + zeno glyph mask rasterization (DownDraft patch).
//!
//! The smallest mask backend: glifo's own skrifa hinting
//! ([`crate::glyph::HINTING_OPTIONS`], Smooth/Normal target — the same
//! options the outline path uses and the closest equivalent to FreeType's
//! `FT_LOAD_DEFAULT`), rasterized to an Alpha coverage mask by zeno. Pure
//! Rust, no swash, no FreeType. Selected via `DD_TEXT_BACKEND=direct`.

use alloc::sync::Arc;
use alloc::vec::Vec;
use std::collections::HashMap;
use std::sync::Mutex;

use skrifa::MetadataProvider;
use skrifa::instance::{LocationRef, Size};
use skrifa::outline::{DrawSettings, HintingInstance, OutlinePen};
use zeno::{Command, Format, Mask as ZenoMask, Origin, Point, Vector};

use crate::Pixmap;
use crate::atlas::RasterMetrics;
use crate::mask::FtMask;
use crate::peniko::FontData;
use crate::peniko::color::PremulRgba8;

/// Per-(font, index, size) hinting instances — mirrors
/// [`crate::glyph::HintCache`] (not reachable here since `HintKey`'s fields
/// are private to the glyph module).
static HINTS: Mutex<Option<HashMap<(u64, u32, u32), HintingInstance>>> = Mutex::new(None);

/// Records a skrifa outline as zeno [`Command`]s (y-up font space, matching
/// [`Origin::BottomLeft`]).
#[derive(Default)]
struct ZenoPen(Vec<Command>);

impl OutlinePen for ZenoPen {
    fn move_to(&mut self, x: f32, y: f32) {
        self.0.push(Command::MoveTo(Point::new(x, y)));
    }
    fn line_to(&mut self, x: f32, y: f32) {
        self.0.push(Command::LineTo(Point::new(x, y)));
    }
    fn quad_to(&mut self, cx0: f32, cy0: f32, x: f32, y: f32) {
        self.0
            .push(Command::QuadTo(Point::new(cx0, cy0), Point::new(x, y)));
    }
    fn curve_to(&mut self, cx0: f32, cy0: f32, cx1: f32, cy1: f32, x: f32, y: f32) {
        self.0.push(Command::CurveTo(
            Point::new(cx0, cy0),
            Point::new(cx1, cy1),
            Point::new(x, y),
        ));
    }
    fn close(&mut self) {
        self.0.push(Command::Close);
    }
}

/// Rasterize a grayscale coverage mask via skrifa hinting + zeno coverage.
///
/// Same contract as the other mask backends: `x_phase` is the fractional
/// horizontal offset in pixels, `ppem` the target size, and the returned
/// [`RasterMetrics`] follow the shared bearing convention.
pub(crate) fn rasterize(font: &FontData, glyph_id: u32, ppem: f32, x_phase: f32) -> Option<FtMask> {
    if !(0.5..=4096.0).contains(&ppem) {
        return None;
    }
    let bytes: &[u8] = font.data.as_ref();
    let font_ref = skrifa::FontRef::from_index(bytes, font.index).ok()?;
    let outlines = font_ref.outline_glyphs();
    let outline = outlines.get(skrifa::GlyphId::new(glyph_id))?;

    let key = (font.data.id(), font.index, ppem.to_bits());
    let mut hints = HINTS.lock().ok()?;
    let map = hints.get_or_insert_with(HashMap::new);
    if map.len() >= 64 {
        map.clear();
    }
    let instance = match map.entry(key) {
        std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
        std::collections::hash_map::Entry::Vacant(e) => e.insert(
            HintingInstance::new(
                &outlines,
                Size::new(ppem),
                LocationRef::default(),
                crate::glyph::HINTING_OPTIONS,
            )
            .ok()?,
        ),
    };

    let mut pen = ZenoPen::default();
    outline
        .draw(DrawSettings::hinted(instance, false), &mut pen)
        .ok()?;
    drop(hints);

    let offset = Vector::new(x_phase, 0.0);
    let mut buf = Vec::new();
    let mut mask = ZenoMask::new(&pen.0[..]);
    // `inspect` must run before `render_into` — it's what computes the mask's
    // size (has_size), without which `placement.top` comes back as the
    // *bottom* edge rather than the top bearing.
    mask.format(Format::Alpha)
        .origin(Origin::BottomLeft)
        .offset(offset)
        .render_offset(offset)
        .inspect(|fmt, w, h| {
            buf.resize(fmt.buffer_size(w, h), 0);
        });
    let p = mask.render_into(&mut buf, None);
    if p.width == 0 || p.height == 0 {
        return Some(FtMask::Empty);
    }
    let (w, h) = (u16::try_from(p.width).ok()?, u16::try_from(p.height).ok()?);
    let boost = crate::mask::font_boost(font);
    let px: Vec<PremulRgba8> = buf
        .iter()
        .take(w as usize * h as usize)
        .map(|&v| {
            let v = crate::mask::apply_boost(v, boost);
            PremulRgba8 {
                r: v,
                g: v,
                b: v,
                a: v,
            }
        })
        .collect();
    let pixmap = Arc::new(Pixmap::from_parts(px, w, h));

    Some(FtMask::Mask {
        pixmap,
        metrics: RasterMetrics {
            width: w,
            height: h,
            bearing_x: i16::try_from(p.left).ok()?,
            bearing_y: i16::try_from(-p.top).ok()?,
        },
    })
}
