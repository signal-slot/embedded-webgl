// Which fonts a CSS font means on this system, and those fonts in memory.
//
// Three ways to find fonts:
//
// - With libfontconfig, loaded at run time when the system has it.  It is
//   what Qt and browsers ask on Linux, and only it knows what "sans-serif"
//   means here: the answer depends on the language of the user and on rules
//   in /etc/fonts that a list of directories does not give.  It also keeps a
//   cache, so no font file is read before it is used.
// - Without it (a small embedded system), by reading every font file in the
//   usual directories once (the `fontdb` crate).
// - Without std (Zephyr), from the fonts that the program hands over in
//   memory (ewgfx_fonts_add).  They are also used in the second way.
//
// All give a `Chain`: the fonts to try for each character, best first.

use crate::prelude::*;
use crate::sync::{Mutex, OnceLock};
#[cfg(not(feature = "std"))]
use hashbrown::HashMap;
#[cfg(feature = "std")]
use std::collections::HashMap;
#[cfg(feature = "std")]
use std::path::{Path, PathBuf};

/// What the `font` property asks for, without the size.
#[derive(Clone, PartialEq, Eq, Hash, Debug)]
pub struct FontRequest {
    /// Family names as written, generic names ("sans-serif") included.
    pub families: Vec<String>,
    /// 1..=1000, as in CSS.
    pub weight: u16,
    pub italic: bool,
}

/// One face of a font file, ready for shaping and for reading outlines.
pub struct LoadedFace {
    // `face` borrows from `data`.  The order of the fields matters: `face`
    // is dropped first.
    face: rustybuzz::Face<'static>,
    _data: Arc<dyn AsRef<[u8]> + Send + Sync>,
    /// Applied to the outlines, in font units with y up: [xx, xy, yx, yy].
    /// Identity, or a slant when the font has no italic face of its own.
    pub matrix: [f32; 4],
}

impl LoadedFace {
    pub fn face(&self) -> &rustybuzz::Face<'_> {
        &self.face
    }

    fn open(data: Arc<dyn AsRef<[u8]> + Send + Sync>, index: u32, matrix: [f32; 4], variations: &[rustybuzz::Variation]) -> Option<Arc<LoadedFace>> {
        let slice = (*data).as_ref();
        // SAFETY: the bytes belong to `data` (a file mapping or memory of
        // the program), which `_data` keeps alive for as long as `face`
        // exists, and which never moves or changes.
        let bytes: &'static [u8] = unsafe { core::slice::from_raw_parts(slice.as_ptr(), slice.len()) };
        let mut face = rustybuzz::Face::from_slice(bytes, index)?;
        if !variations.is_empty() {
            face.set_variations(variations);
        }
        Some(Arc::new(LoadedFace { face, _data: data, matrix }))
    }
}

/// Font files are mapped once and stay mapped: a page uses few of them, and
/// uses them again and again.
#[cfg(feature = "std")]
fn mapped_file(path: &Path) -> Option<Arc<memmap2::Mmap>> {
    static FILES: Mutex<Option<HashMap<PathBuf, Arc<memmap2::Mmap>>>> = Mutex::new(None);
    let mut files = FILES.lock();
    let files = files.get_or_insert_with(HashMap::new);
    if let Some(found) = files.get(path) {
        return Some(found.clone());
    }
    let file = std::fs::File::open(path).ok()?;
    // SAFETY: a font file that changes while it is mapped could make the
    // parser read other bytes than it checked.  The parsers used here check
    // every offset at the time of each read, so the worst case is a wrong
    // glyph.  Qt and FreeType map font files in the same way.
    let map = Arc::new(unsafe { memmap2::Mmap::map(&file) }.ok()?);
    files.insert(path.to_path_buf(), map.clone());
    Some(map)
}

/// One font of a chain.  It is opened when a character first needs it.
struct Candidate {
    source: Source,
    loaded: OnceLock<Option<Arc<LoadedFace>>>,
}

enum Source {
    /// A font of the set that libfontconfig sorted, and its character set.
    #[cfg(feature = "std")]
    Fontconfig { font: *mut fc::Pattern, charset: *const fc::CharSet },
    /// A face that the directory scan found, or one in memory.
    Known(scan::Face),
}

/// The fonts for one request, best first.
pub struct Chain {
    candidates: Vec<Candidate>,
    /// Which candidate draws a character; None when no font has it.
    by_char: Mutex<HashMap<char, Option<usize>>>,
    /// What the candidates of libfontconfig point into.
    #[cfg(feature = "std")]
    fontconfig: Option<fc::Sorted>,
}

// SAFETY: the pointers in `Source::Fontconfig` point into `fontconfig`, which
// the chain owns and which is not changed after it was made.  libfontconfig
// allows reading its objects from several threads.
unsafe impl Send for Chain {}
unsafe impl Sync for Chain {}

impl Chain {
    fn face(&self, index: usize) -> Option<Arc<LoadedFace>> {
        let candidate = self.candidates.get(index)?;
        candidate
            .loaded
            .get_or_init(|| match &candidate.source {
                #[cfg(feature = "std")]
                Source::Fontconfig { font, .. } => {
                    let prepared = self.fontconfig.as_ref()?.prepare(*font)?;
                    LoadedFace::open(mapped_file(&prepared.path)?, prepared.index, prepared.matrix, &prepared.variations)
                }
                Source::Known(face) => {
                    // The slant FreeType and fontconfig use for a font without an italic face.
                    let matrix = if face.slant { [1.0, 0.2, 0.0, 1.0] } else { [1.0, 0.0, 0.0, 1.0] };
                    LoadedFace::open(face.data()?, face.index, matrix, &[])
                }
            })
            .clone()
    }

    /// The font the request means: its metrics are those of the text.
    pub fn primary(&self) -> Option<Arc<LoadedFace>> {
        (0..self.candidates.len()).find_map(|index| self.face(index))
    }

    /// The first font of the chain that has a glyph for `c`, with its place
    /// in the chain.
    pub fn face_for(&self, c: char) -> Option<(usize, Arc<LoadedFace>)> {
        let known = self.by_char.lock().get(&c).copied();
        let index = match known {
            Some(index) => index,
            None => {
                let index = (0..self.candidates.len()).find(|&index| self.has(index, c));
                self.by_char.lock().insert(c, index);
                index
            }
        }?;
        Some((index, self.face(index)?))
    }

    fn has(&self, index: usize, c: char) -> bool {
        // libfontconfig knows without opening the file.
        #[cfg(feature = "std")]
        if let (Source::Fontconfig { charset, .. }, Some(sorted)) = (&self.candidates[index].source, &self.fontconfig) {
            if !sorted.has_char(*charset, c) {
                return false;
            }
        }
        self.face(index).is_some_and(|face| face.face().glyph_index(c).is_some())
    }
}

/// The chain for a request.  Chains are kept: making one costs a few
/// milliseconds, and a page asks for the same fonts all the time.
static CHAINS: Mutex<Option<HashMap<FontRequest, Arc<Chain>>>> = Mutex::new(None);

pub fn chain(request: &FontRequest) -> Arc<Chain> {
    // A page that makes up font names without end must not fill the memory.
    const MOST: usize = 64;
    let mut chains = CHAINS.lock();
    let chains = chains.get_or_insert_with(HashMap::new);
    if let Some(found) = chains.get(request) {
        return found.clone();
    }
    if chains.len() >= MOST {
        chains.clear();
    }
    let made = Arc::new(make_chain(request));
    chains.insert(request.clone(), made.clone());
    made
}

fn make_chain(request: &FontRequest) -> Chain {
    #[cfg(feature = "std")]
    if let Some(sorted) = fc::library().and_then(|library| library.sort(request)) {
        let candidates = sorted
            .fonts()
            .into_iter()
            .map(|(font, charset)| Candidate { source: Source::Fontconfig { font, charset }, loaded: OnceLock::new() })
            .collect();
        return Chain { candidates, by_char: Mutex::new(HashMap::new()), fontconfig: Some(sorted) };
    }
    let candidates = scan::chain(request).into_iter().map(|face| Candidate { source: Source::Known(face), loaded: OnceLock::new() }).collect();
    Chain {
        candidates,
        by_char: Mutex::new(HashMap::new()),
        #[cfg(feature = "std")]
        fontconfig: None,
    }
}

/// Adds the fonts of a font file (or collection) in memory, which must stay
/// there and unchanged for as long as the program runs.  Requests asked for
/// later can use them.  Returns how many faces were found.
pub fn add_static(data: &'static [u8]) -> usize {
    let added = scan::add(Arc::new(data));
    // Chains made before do not know the new faces.
    CHAINS.lock().take();
    added
}

/// libfontconfig, used through the few functions declared here.
#[cfg(feature = "std")]
mod fc {
    use super::FontRequest;
    use std::ffi::{CStr, CString, c_char, c_double, c_int, c_uchar};
    use std::path::PathBuf;
    use std::sync::{Mutex, OnceLock};

    #[repr(C)]
    pub struct Pattern {
        _private: [u8; 0],
    }
    #[repr(C)]
    pub struct CharSet {
        _private: [u8; 0],
    }
    #[repr(C)]
    struct FontSet {
        nfont: c_int,
        sfont: c_int,
        fonts: *mut *mut Pattern,
    }
    #[repr(C)]
    struct Matrix {
        xx: c_double,
        xy: c_double,
        yx: c_double,
        yy: c_double,
    }
    type Config = std::ffi::c_void;

    const RESULT_MATCH: c_int = 0; // FcResultMatch
    const MATCH_PATTERN: c_int = 0; // FcMatchPattern
    const SLANT_ITALIC: c_int = 100; // FC_SLANT_ITALIC

    pub struct Library {
        // The functions below are valid while this is loaded, which is for ever.
        _library: libloading::Library,
        pattern_create: unsafe extern "C" fn() -> *mut Pattern,
        pattern_destroy: unsafe extern "C" fn(*mut Pattern),
        pattern_add_string: unsafe extern "C" fn(*mut Pattern, *const c_char, *const c_uchar) -> c_int,
        pattern_add_integer: unsafe extern "C" fn(*mut Pattern, *const c_char, c_int) -> c_int,
        pattern_get_string: unsafe extern "C" fn(*const Pattern, *const c_char, c_int, *mut *mut c_uchar) -> c_int,
        pattern_get_integer: unsafe extern "C" fn(*const Pattern, *const c_char, c_int, *mut c_int) -> c_int,
        pattern_get_bool: unsafe extern "C" fn(*const Pattern, *const c_char, c_int, *mut c_int) -> c_int,
        pattern_get_matrix: unsafe extern "C" fn(*const Pattern, *const c_char, c_int, *mut *mut Matrix) -> c_int,
        pattern_get_charset: unsafe extern "C" fn(*const Pattern, *const c_char, c_int, *mut *mut CharSet) -> c_int,
        config_substitute: unsafe extern "C" fn(*mut Config, *mut Pattern, c_int) -> c_int,
        default_substitute: unsafe extern "C" fn(*mut Pattern),
        font_sort: unsafe extern "C" fn(*mut Config, *mut Pattern, c_int, *mut *mut CharSet, *mut c_int) -> *mut FontSet,
        font_render_prepare: unsafe extern "C" fn(*mut Config, *mut Pattern, *mut Pattern) -> *mut Pattern,
        font_set_destroy: unsafe extern "C" fn(*mut FontSet),
        charset_has_char: unsafe extern "C" fn(*const CharSet, u32) -> c_int,
        weight_from_opentype: unsafe extern "C" fn(c_int) -> c_int,
    }

    /// The library, or None on a system without it.
    pub fn library() -> Option<&'static Library> {
        static LIBRARY: OnceLock<Option<Library>> = OnceLock::new();
        LIBRARY.get_or_init(Library::load).as_ref()
    }

    /// Matching and preparing change reference counts inside the library;
    /// one call at a time keeps this code right with any version of it.
    static CALLS: Mutex<()> = Mutex::new(());

    impl Library {
        fn load() -> Option<Library> {
            // SAFETY: loading libfontconfig runs no code of ours, and each
            // symbol is given the type of its declaration in fontconfig.h.
            unsafe {
                let library = libloading::Library::new("libfontconfig.so.1").ok()?;
                macro_rules! symbol {
                    ($name:literal) => {
                        *library.get(concat!($name, "\0").as_bytes()).ok()?
                    };
                }
                Some(Library {
                    pattern_create: symbol!("FcPatternCreate"),
                    pattern_destroy: symbol!("FcPatternDestroy"),
                    pattern_add_string: symbol!("FcPatternAddString"),
                    pattern_add_integer: symbol!("FcPatternAddInteger"),
                    pattern_get_string: symbol!("FcPatternGetString"),
                    pattern_get_integer: symbol!("FcPatternGetInteger"),
                    pattern_get_bool: symbol!("FcPatternGetBool"),
                    pattern_get_matrix: symbol!("FcPatternGetMatrix"),
                    pattern_get_charset: symbol!("FcPatternGetCharSet"),
                    config_substitute: symbol!("FcConfigSubstitute"),
                    default_substitute: symbol!("FcDefaultSubstitute"),
                    font_sort: symbol!("FcFontSort"),
                    font_render_prepare: symbol!("FcFontRenderPrepare"),
                    font_set_destroy: symbol!("FcFontSetDestroy"),
                    charset_has_char: symbol!("FcCharSetHasChar"),
                    weight_from_opentype: symbol!("FcWeightFromOpenType"),
                    _library: library,
                })
            }
        }

        /// Every font of the system, sorted by how well it fits the request:
        /// what `fc-match -s` prints.
        pub fn sort(&'static self, request: &FontRequest) -> Option<Sorted> {
            let _one = CALLS.lock().ok()?;
            // SAFETY: the calls follow the documentation of fontconfig; every
            // object made here is destroyed here or by `Sorted`.
            unsafe {
                let pattern = (self.pattern_create)();
                if pattern.is_null() {
                    return None;
                }
                for family in &request.families {
                    if let Ok(family) = CString::new(family.as_str()) {
                        (self.pattern_add_string)(pattern, c"family".as_ptr(), family.as_ptr().cast());
                    }
                }
                (self.pattern_add_integer)(pattern, c"weight".as_ptr(), (self.weight_from_opentype)(request.weight as c_int));
                (self.pattern_add_integer)(pattern, c"slant".as_ptr(), if request.italic { SLANT_ITALIC } else { 0 });
                // The rules of the system, then the language of the user and the other defaults.
                (self.config_substitute)(core::ptr::null_mut(), pattern, MATCH_PATTERN);
                (self.default_substitute)(pattern);
                let mut result: c_int = 0;
                let set = (self.font_sort)(core::ptr::null_mut(), pattern, 0, core::ptr::null_mut(), &mut result);
                if set.is_null() {
                    (self.pattern_destroy)(pattern);
                    return None;
                }
                Some(Sorted { library: self, pattern, set })
            }
        }
    }

    /// The answer to one request.  It owns the pattern and the set of fonts.
    pub struct Sorted {
        library: &'static Library,
        pattern: *mut Pattern,
        set: *mut FontSet,
    }

    /// What is needed to open a font of the set.
    pub struct Prepared {
        pub path: PathBuf,
        pub index: u32,
        pub matrix: [f32; 4],
        pub variations: Vec<rustybuzz::Variation>,
    }

    impl Sorted {
        /// The fonts with outlines, in order, each with its character set.
        pub fn fonts(&self) -> Vec<(*mut Pattern, *const CharSet)> {
            let library = self.library;
            // SAFETY: `set` is a valid FcFontSet until `self` is dropped.
            unsafe {
                let set = &*self.set;
                let fonts = core::slice::from_raw_parts(set.fonts, set.nfont.max(0) as usize);
                fonts
                    .iter()
                    .filter_map(|&font| {
                        // Bitmap fonts have no outline to fill.
                        let mut outline: c_int = 0;
                        if (library.pattern_get_bool)(font, c"outline".as_ptr(), 0, &mut outline) != RESULT_MATCH || outline == 0 {
                            return None;
                        }
                        // One face of a variable font at a fixed weight.  The
                        // set also has the font itself, which is used instead
                        // (with the weight that is asked for).
                        let (mut index, mut variable): (c_int, c_int) = (0, 0);
                        (library.pattern_get_integer)(font, c"index".as_ptr(), 0, &mut index);
                        (library.pattern_get_bool)(font, c"variable".as_ptr(), 0, &mut variable);
                        if index >> 16 != 0 && variable == 0 {
                            return None;
                        }
                        let mut charset: *mut CharSet = core::ptr::null_mut();
                        if (library.pattern_get_charset)(font, c"charset".as_ptr(), 0, &mut charset) != RESULT_MATCH {
                            return None;
                        }
                        Some((font, charset as *const CharSet))
                    })
                    .collect()
            }
        }

        pub fn has_char(&self, charset: *const CharSet, c: char) -> bool {
            // SAFETY: `charset` belongs to a font of `set`.
            unsafe { (self.library.charset_has_char)(charset, c as u32) != 0 }
        }

        /// The file of a font of the set, and how the request changes it:
        /// the slant of an italic that the font does not have, and the
        /// settings of a variable font.
        pub fn prepare(&self, font: *mut Pattern) -> Option<Prepared> {
            let library = self.library;
            let _one = CALLS.lock().ok()?;
            // SAFETY: `font` is a font of `set`; the pattern made here is destroyed here.
            unsafe {
                let prepared = (library.font_render_prepare)(core::ptr::null_mut(), self.pattern, font);
                if prepared.is_null() {
                    return None;
                }
                let string = |name: &CStr| {
                    let mut value: *mut c_uchar = core::ptr::null_mut();
                    if (library.pattern_get_string)(prepared, name.as_ptr(), 0, &mut value) != RESULT_MATCH || value.is_null() {
                        return None;
                    }
                    Some(CStr::from_ptr(value.cast()).to_string_lossy().into_owned())
                };
                let path = string(c"file").map(PathBuf::from);
                let mut index: c_int = 0;
                (library.pattern_get_integer)(prepared, c"index".as_ptr(), 0, &mut index);
                let mut matrix = [1.0, 0.0, 0.0, 1.0];
                let mut found: *mut Matrix = core::ptr::null_mut();
                if (library.pattern_get_matrix)(prepared, c"matrix".as_ptr(), 0, &mut found) == RESULT_MATCH && !found.is_null() {
                    let m = &*found;
                    matrix = [m.xx as f32, m.xy as f32, m.yx as f32, m.yy as f32];
                }
                // "wght=700,wdth=100"
                let variations = string(c"fontvariations")
                    .unwrap_or_default()
                    .split(',')
                    .filter_map(|setting| {
                        let (tag, value) = setting.split_once('=')?;
                        let tag: [u8; 4] = tag.trim().as_bytes().try_into().ok()?;
                        Some(rustybuzz::Variation { tag: rustybuzz::ttf_parser::Tag::from_bytes(&tag), value: value.trim().parse().ok()? })
                    })
                    .collect();
                (library.pattern_destroy)(prepared);
                Some(Prepared { path: path?, index: (index & 0xffff) as u32, matrix, variations })
            }
        }
    }

    impl Drop for Sorted {
        fn drop(&mut self) {
            let _one = CALLS.lock();
            // SAFETY: both were made by `Library::sort` and are not used after this.
            unsafe {
                (self.library.font_set_destroy)(self.set);
                (self.library.pattern_destroy)(self.pattern);
            }
        }
    }
}

/// The fonts that are known without libfontconfig: those of the usual
/// directories (with std) and those in memory.
mod scan {
    use super::FontRequest;
    use crate::prelude::*;
    use crate::sync::Mutex;

    /// A face of a known font.
    pub struct Face {
        source: fontdb::Source,
        pub index: u32,
        /// Drawn slanted: an italic was asked for, and the face is not one.
        pub slant: bool,
    }

    impl Face {
        /// The bytes of the font, from memory or a file mapping.
        pub fn data(&self) -> Option<Arc<dyn AsRef<[u8]> + Send + Sync>> {
            match &self.source {
                fontdb::Source::Binary(data) => Some(data.clone()),
                #[cfg(feature = "std")]
                fontdb::Source::File(path) | fontdb::Source::SharedFile(path, _) => Some(super::mapped_file(path)?),
            }
        }
    }

    /// Made at the first request (that reads the font directories) or when
    /// a font in memory is added.
    static DATABASE: Mutex<Option<fontdb::Database>> = Mutex::new(None);

    fn new_database() -> fontdb::Database {
        #[allow(unused_mut)]
        let mut database = fontdb::Database::new();
        #[cfg(feature = "std")]
        database.load_system_fonts();
        database
    }

    pub fn add(data: Arc<dyn AsRef<[u8]> + Send + Sync>) -> usize {
        let mut database = DATABASE.lock();
        let database = database.get_or_insert_with(new_database);
        database.load_font_source(fontdb::Source::Binary(data)).len()
    }

    /// What a generic name means when nothing on the system says so: common
    /// free fonts, the first that is installed.
    fn generic(name: &str) -> Option<&'static [&'static str]> {
        Some(match name {
            "sans-serif" | "system-ui" | "ui-sans-serif" => &["Noto Sans", "DejaVu Sans", "Liberation Sans", "Roboto", "Open Sans", "Arimo"],
            "serif" | "ui-serif" => &["Noto Serif", "DejaVu Serif", "Liberation Serif", "Tinos"],
            "monospace" | "ui-monospace" => &["Noto Sans Mono", "DejaVu Sans Mono", "Liberation Mono", "Cousine"],
            "cursive" | "fantasy" => &[],
            _ => return None,
        })
    }

    /// The faces to use, best first: the families of the request, then every
    /// other font, the most similar in style first.
    pub fn chain(request: &FontRequest) -> Vec<Face> {
        let mut database = DATABASE.lock();
        let database = database.get_or_insert_with(new_database);
        let style = if request.italic { fontdb::Style::Italic } else { fontdb::Style::Normal };
        let mut ids = Vec::new();
        let mut push = |name: &str| {
            // Family names are compared without regard to case, as in CSS.
            let Some(found) = database.faces().find_map(|face| face.families.iter().find(|(family, _)| family.eq_ignore_ascii_case(name)))
            else {
                return;
            };
            let query = fontdb::Query {
                families: &[fontdb::Family::Name(&found.0)],
                weight: fontdb::Weight(request.weight),
                stretch: fontdb::Stretch::Normal,
                style,
            };
            if let Some(id) = database.query(&query) {
                if !ids.contains(&id) {
                    ids.push(id);
                }
            }
        };
        for family in &request.families {
            match generic(&family.to_ascii_lowercase()) {
                Some(names) => names.iter().for_each(|name| push(name)),
                None => push(family),
            }
        }
        // An unknown family is drawn with the default font.
        generic("sans-serif").unwrap_or_default().iter().for_each(|name| push(name));
        let mut others: Vec<&fontdb::FaceInfo> = database.faces().filter(|face| !ids.contains(&face.id)).collect();
        others.sort_by_key(|face| {
            let slanted = face.style != fontdb::Style::Normal;
            (slanted != request.italic, face.weight.0.abs_diff(request.weight))
        });
        ids.extend(others.iter().map(|face| face.id));
        ids.iter()
            .filter_map(|&id| {
                let face = database.face(id)?;
                Some(Face { source: face.source.clone(), index: face.index, slant: request.italic && face.style == fontdb::Style::Normal })
            })
            .collect()
    }

    #[cfg(all(test, feature = "std"))]
    mod tests {
        use super::*;

        #[test]
        fn the_scan_finds_a_default_font() {
            let request = FontRequest { families: vec!["No Such Family".into(), "sans-serif".into()], weight: 400, italic: false };
            let found = chain(&request);
            assert!(!found.is_empty(), "this system has fonts in the usual directories");
            assert!(found[0].data().is_some());
        }
    }
}

/// For tests of a build without std, which only knows fonts in memory: the
/// fonts that fontconfig names for Latin, Japanese, Hebrew and Arabic text,
/// read into memory.  With std, the fonts of the system are used as they are.
#[cfg(test)]
pub fn for_tests() {
    #[cfg(not(feature = "std"))]
    {
        static ADDED: std::sync::Once = std::sync::Once::new();
        ADDED.call_once(|| {
            for pattern in ["sans-serif", "sans-serif:lang=ja", "sans-serif:lang=he", "sans-serif:lang=ar"] {
                let found = std::process::Command::new("fc-match").args(["--format=%{file}", pattern]).output().expect("fc-match runs");
                let path = String::from_utf8(found.stdout).unwrap();
                let data: &'static [u8] = std::fs::read(&path).expect("the font file").leak();
                assert!(add_static(data) > 0, "{path}");
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_chain_has_latin_and_japanese() {
        for_tests();
        let request = FontRequest { families: vec!["sans-serif".into()], weight: 400, italic: false };
        let chain = chain(&request);
        assert!(chain.primary().is_some());
        assert!(chain.face_for('A').is_some());
        assert!(chain.face_for('東').is_some());
        assert!(chain.face_for('\u{10ffff}').is_none());
    }
}
