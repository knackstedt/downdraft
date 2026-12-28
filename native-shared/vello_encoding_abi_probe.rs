// Layout probe for the html-ui GPU-direct vello handoff.
//
// This file is textually `include!`d into each cdylib that participates in
// the handoff. Do not move it into a shared rlib: the point is that these
// measurements are compiled in the artifact being probed. Rust's default
// type representation does not have a stable cross-cdylib ABI, and equal
// crate versions / equal `Encoding` sizes are not sufficient evidence that
// two independently-built cdylibs laid out nested types the same way.

use std::mem::{align_of, offset_of, size_of};
use std::sync::Arc;

use vello::peniko::{ColorStop, FontData, ImageData, ImageSampler};
use vello_encoding::{
    Encoding, FontEmbolden, Glyph, GlyphRun, NormalizedCoord, Patch, Resources, StreamOffsets,
    Style, Transform,
};

fn mix(mut h: u64, v: u64) -> u64 {
    h ^= v
        .wrapping_add(0x9e37_79b9_7f4a_7c15)
        .wrapping_add(h << 6)
        .wrapping_add(h >> 2);
    h = h.rotate_left(23);
    h.wrapping_mul(0x1000_0000_01b3)
}

fn mix_type<T>(h: u64) -> u64 {
    mix(mix(h, size_of::<T>() as u64), align_of::<T>() as u64)
}

fn mix_size_align<T>(h: u64) -> u64 {
    mix_type::<T>(h)
}

/// Identify the field order of `Vec<T>` without naming its private fields.
/// The word positions of ptr/len/cap are part of the effective layout when a
/// Vec is embedded in another repr(Rust) struct. Returns a small permutation
/// tag, or a sentinel when the representation is not the expected three-word
/// one on this target.
fn vec_layout_tag<T>() -> u64 {
    if size_of::<Vec<T>>() != 3 * size_of::<usize>() || align_of::<Vec<T>>() != align_of::<usize>()
    {
        return 0xff00 ^ (size_of::<Vec<T>>() as u64) ^ ((align_of::<Vec<T>>() as u64) << 32);
    }
    let v = Vec::<T>::with_capacity(19);
    let ptr = v.as_ptr() as usize;
    let len = v.len();
    let cap = v.capacity();
    let base = &v as *const Vec<T> as *const usize;
    // SAFETY: the size check above establishes three usize-sized words in the
    // object. This reads the representation only to fingerprint it; the Vec is
    // otherwise used and dropped normally.
    let words = unsafe { [*base, *base.add(1), *base.add(2)] };
    let pos = |needle: usize| words.iter().position(|&w| w == needle).map(|p| p as u64);
    match (pos(ptr), pos(len), pos(cap)) {
        (Some(p), Some(l), Some(c)) if p != l && p != c && l != c => (p << 8) | (l << 4) | c,
        _ => 0xffff,
    }
}

/// Locate Blob's public numeric id inside its private representation. The
/// adjacent trait-object Arc is two words; if those fields are reordered, the
/// id's offset changes even though Blob's size/alignment do not.
fn blob_layout_tag() -> u64 {
    let data: Arc<dyn AsRef<[u8]> + Send + Sync> = Arc::new(vec![7u8, 8, 9]);
    const ID: u64 = 0x4f44_4952_454e_5453;
    let blob = vello::peniko::Blob::<u8>::from_raw_parts(data, ID);
    let words = size_of::<vello::peniko::Blob<u8>>() / size_of::<usize>();
    let base = &blob as *const vello::peniko::Blob<u8> as *const usize;
    let mut offset = 0xffffu64;
    for i in 0..words {
        // SAFETY: each read is inside the live Blob object. Blob is a small
        // repr(Rust) aggregate of pointer/usize-sized fields on supported
        // targets; unmatched layouts produce the sentinel rather than being
        // trusted by the caller.
        let word = unsafe { *base.add(i) };
        if word == ID as usize {
            offset = (i * size_of::<usize>()) as u64;
            break;
        }
    }
    offset
}

trait VelloAbiProbeTrait {}
#[allow(dead_code)]
struct VelloAbiProbePointee(u8);
impl VelloAbiProbeTrait for VelloAbiProbePointee {}

/// Identify whether a trait-object fat pointer stores data before metadata or
/// vice versa. Blob resources contain `Arc<dyn AsRef<[u8]> + Send + Sync>`, so
/// this ordering is part of the effective handoff ABI.
fn dyn_ptr_layout_tag() -> u64 {
    if size_of::<*mut dyn VelloAbiProbeTrait>() != 2 * size_of::<usize>() {
        return 0xffff;
    }
    let concrete = Box::new(VelloAbiProbePointee(1));
    let data_addr = &*concrete as *const VelloAbiProbePointee as usize;
    let obj: Box<dyn VelloAbiProbeTrait> = concrete;
    let raw = Box::into_raw(obj);
    let words = &raw as *const *mut dyn VelloAbiProbeTrait as *const usize;
    // SAFETY: reads the two words of the live fat-pointer value in `raw`.
    // `raw` is then reconstructed and dropped exactly once.
    let (w0, w1) = unsafe { (*words, *words.add(1)) };
    let tag = if w0 == data_addr {
        0
    } else if w1 == data_addr {
        1
    } else {
        0xff
    };
    drop(unsafe { Box::from_raw(raw) });
    tag
}

/// Best-effort fingerprint of every repr(Rust) layout that participates in an
/// encoded scene. It intentionally includes nested resource types: the outer
/// Encoding can keep the same size/alignment even when a glyph run or blob is
/// laid out differently by another independent rustc codegen unit graph.
pub(crate) fn vello_encoding_abi_fingerprint() -> u64 {
    let mut h = 0xcbf2_9ce4_8422_2325u64 ^ 0x0000_0000_0001_0001u64;

    h = mix_size_align::<Encoding>(h);
    h = mix(h, offset_of!(Encoding, path_tags) as u64);
    h = mix(h, offset_of!(Encoding, path_data) as u64);
    h = mix(h, offset_of!(Encoding, draw_tags) as u64);
    h = mix(h, offset_of!(Encoding, draw_data) as u64);
    h = mix(h, offset_of!(Encoding, transforms) as u64);
    h = mix(h, offset_of!(Encoding, styles) as u64);
    h = mix(h, offset_of!(Encoding, resources) as u64);
    h = mix(h, offset_of!(Encoding, n_paths) as u64);
    h = mix(h, offset_of!(Encoding, n_path_segments) as u64);
    h = mix(h, offset_of!(Encoding, n_clips) as u64);
    h = mix(h, offset_of!(Encoding, n_open_clips) as u64);
    h = mix(h, offset_of!(Encoding, flags) as u64);

    h = mix_size_align::<Resources>(h);
    h = mix(h, offset_of!(Resources, patches) as u64);
    h = mix(h, offset_of!(Resources, color_stops) as u64);
    h = mix(h, offset_of!(Resources, glyphs) as u64);
    h = mix(h, offset_of!(Resources, glyph_runs) as u64);
    h = mix(h, offset_of!(Resources, normalized_coords) as u64);

    h = mix_size_align::<GlyphRun>(h);
    h = mix(h, offset_of!(GlyphRun, font) as u64);
    h = mix(h, offset_of!(GlyphRun, transform) as u64);
    h = mix(h, offset_of!(GlyphRun, glyph_transform) as u64);
    h = mix(h, offset_of!(GlyphRun, brush_transform) as u64);
    h = mix(h, offset_of!(GlyphRun, font_size) as u64);
    h = mix(h, offset_of!(GlyphRun, font_embolden) as u64);
    h = mix(h, offset_of!(GlyphRun, hint) as u64);
    h = mix(h, offset_of!(GlyphRun, normalized_coords) as u64);
    h = mix(h, offset_of!(GlyphRun, style) as u64);
    h = mix(h, offset_of!(GlyphRun, glyphs) as u64);
    h = mix(h, offset_of!(GlyphRun, stream_offsets) as u64);

    h = mix_size_align::<FontEmbolden>(h);
    h = mix(h, offset_of!(FontEmbolden, amount) as u64);
    h = mix(h, offset_of!(FontEmbolden, join) as u64);
    h = mix(h, offset_of!(FontEmbolden, miter_limit) as u64);
    h = mix(h, offset_of!(FontEmbolden, tolerance) as u64);

    h = mix_size_align::<StreamOffsets>(h);
    h = mix(h, offset_of!(StreamOffsets, path_tags) as u64);
    h = mix(h, offset_of!(StreamOffsets, path_data) as u64);
    h = mix(h, offset_of!(StreamOffsets, draw_tags) as u64);
    h = mix(h, offset_of!(StreamOffsets, draw_data) as u64);
    h = mix(h, offset_of!(StreamOffsets, transforms) as u64);
    h = mix(h, offset_of!(StreamOffsets, styles) as u64);

    h = mix_size_align::<FontData>(h);
    h = mix(h, offset_of!(FontData, data) as u64);
    h = mix(h, offset_of!(FontData, index) as u64);

    h = mix_size_align::<ImageData>(h);
    h = mix(h, offset_of!(ImageData, data) as u64);
    h = mix(h, offset_of!(ImageData, format) as u64);
    h = mix(h, offset_of!(ImageData, alpha_type) as u64);
    h = mix(h, offset_of!(ImageData, width) as u64);
    h = mix(h, offset_of!(ImageData, height) as u64);

    h = mix_size_align::<ImageSampler>(h);
    h = mix(h, offset_of!(ImageSampler, x_extend) as u64);
    h = mix(h, offset_of!(ImageSampler, y_extend) as u64);
    h = mix(h, offset_of!(ImageSampler, quality) as u64);
    h = mix(h, offset_of!(ImageSampler, alpha) as u64);

    h = mix_size_align::<ColorStop>(h);
    h = mix(h, offset_of!(ColorStop, offset) as u64);
    h = mix(h, offset_of!(ColorStop, color) as u64);
    h = mix_size_align::<vello::peniko::color::DynamicColor>(h);
    h = mix(h, offset_of!(vello::peniko::color::DynamicColor, cs) as u64);
    h = mix(
        h,
        offset_of!(vello::peniko::color::DynamicColor, flags) as u64,
    );
    h = mix(
        h,
        offset_of!(vello::peniko::color::DynamicColor, components) as u64,
    );

    h = mix_size_align::<Transform>(h);
    h = mix(h, offset_of!(Transform, matrix) as u64);
    h = mix(h, offset_of!(Transform, translation) as u64);
    h = mix_size_align::<Style>(h);
    h = mix(h, offset_of!(Style, flags_and_miter_limit) as u64);
    h = mix(h, offset_of!(Style, line_width) as u64);
    h = mix_size_align::<Glyph>(h);
    h = mix(h, offset_of!(Glyph, id) as u64);
    h = mix(h, offset_of!(Glyph, x) as u64);
    h = mix(h, offset_of!(Glyph, y) as u64);
    h = mix_size_align::<Patch>(h);
    h = mix_size_align::<Option<Transform>>(h);
    h = mix_size_align::<std::ops::Range<usize>>(h);
    h = mix(h, offset_of!(std::ops::Range<usize>, start) as u64);
    h = mix(h, offset_of!(std::ops::Range<usize>, end) as u64);
    h = mix_size_align::<vello::peniko::Blob<u8>>(h);

    h = mix(h, vec_layout_tag::<u8>());
    h = mix(h, vec_layout_tag::<NormalizedCoord>());
    h = mix(h, vec_layout_tag::<u32>());
    h = mix(h, vec_layout_tag::<Glyph>());
    h = mix(h, vec_layout_tag::<GlyphRun>());
    h = mix(h, vec_layout_tag::<Patch>());
    h = mix(h, blob_layout_tag());
    h = mix(h, dyn_ptr_layout_tag());
    h
}
