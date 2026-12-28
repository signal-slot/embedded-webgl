//! Finds libembedded-webgl.so, the C library with the runtime and V8 inside,
//! and links it.  The first of these that applies:
//!
//! 1. EWGL_LIB_DIR: a directory that has the library (your own build).
//! 2. This crate inside its repository, and the repository built with CMake:
//!    the build directory (../../build).
//! 3. The library made for this version and target.  EWGL_PREBUILT_ARCHIVE
//!    names its archive as a file; otherwise the build script downloads it
//!    from EWGL_PREBUILT_URL, by default the release of this version on
//!    GitHub.  The archive must have the SHA-256 that prebuilt.sha256 lists.
//!
//! Without the feature "runtime" (the copy in an application's
//! [build-dependencies]) nothing is linked.

use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};

const LIBRARY: &str = "libembedded-webgl.so";
const RELEASES: &str = "https://github.com/signal-slot/embedded-webgl/releases/download";

fn main() {
    for name in ["EWGL_LIB_DIR", "EWGL_PREBUILT_ARCHIVE", "EWGL_PREBUILT_URL"] {
        println!("cargo:rerun-if-env-changed={name}");
    }
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=prebuilt.sha256");
    let package = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    // For the build scripts of applications (DEP_EMBEDDED_WEBGL_SLINT_DIR):
    // the directory of webgl.slint.
    println!("cargo:slint_dir={}", package.join("slint").display());
    if std::env::var_os("CARGO_FEATURE_RUNTIME").is_none() {
        return;
    }
    // docs.rs builds the documentation without a network, and rustdoc links
    // nothing: no library is needed there.
    println!("cargo:rerun-if-env-changed=DOCS_RS");
    if std::env::var_os("DOCS_RS").is_some() {
        return;
    }

    let directory = match library_directory(&package) {
        Ok(directory) => directory,
        Err(why) => {
            // Not a panic: cargo shows these lines without a backtrace.
            for line in why.lines() {
                println!("cargo:warning={line}");
            }
            std::process::exit(1);
        }
    };
    println!("cargo:rerun-if-changed={}", directory.join(LIBRARY).display());
    println!("cargo:rustc-link-search=native={}", directory.display());
    println!("cargo:rustc-link-lib=dylib=embedded-webgl");
    // For this package's own examples.  An application gets the same from
    // embedded_webgl::build::compile() in its build script.
    if package.join("examples").is_dir() {
        println!("cargo:rustc-link-arg-examples=-Wl,-rpath,{}", directory.display());
    }
    // DEP_EMBEDDED_WEBGL_LIB_DIR: where the library and icudtl.dat are.
    println!("cargo:lib_dir={}", directory.display());
}

fn library_directory(package: &Path) -> Result<PathBuf, String> {
    if let Some(directory) = std::env::var_os("EWGL_LIB_DIR").map(PathBuf::from) {
        let directory = directory.canonicalize().unwrap_or(directory);
        if !directory.join(LIBRARY).exists() {
            return Err(format!("EWGL_LIB_DIR: {LIBRARY} is not in {}", directory.display()));
        }
        return Ok(directory);
    }
    // The repository's own build is for the machine that builds: not for
    // another target.
    let native = std::env::var("TARGET").ok() == std::env::var("HOST").ok();
    if native
        && let Ok(directory) = package.join("../../build").canonicalize()
        && directory.join(LIBRARY).exists()
        && package.join("../../runtime/capi/ewgl.h").exists()
    {
        return Ok(directory);
    }
    prebuilt(package)
}

/// The library for this version and target, unpacked in OUT_DIR.
fn prebuilt(package: &Path) -> Result<PathBuf, String> {
    let version = std::env::var("CARGO_PKG_VERSION").unwrap();
    let target = std::env::var("TARGET").unwrap();
    let archive = format!("embedded-webgl-{version}-{target}.tar.gz");
    let list = std::fs::read_to_string(package.join("prebuilt.sha256")).map_err(|error| format!("prebuilt.sha256: {error}"))?;
    let entries: Vec<(&str, &str)> = list
        .lines()
        .filter(|line| !line.trim().is_empty() && !line.starts_with('#'))
        .filter_map(|line| line.split_once(char::is_whitespace))
        .map(|(sum, name)| (sum.trim(), name.trim()))
        .collect();
    let Some((expected, _)) = entries.iter().find(|(_, name)| *name == archive) else {
        let known: Vec<&str> = entries.iter().map(|(_, name)| *name).collect();
        return Err(format!(
            "embedded-webgl {version} has no library made for the target {target}.\n\
             Made for: {}.\n\
             Build the library yourself (the README of https://github.com/signal-slot/embedded-webgl) \
             and set EWGL_LIB_DIR to the directory that has {LIBRARY}.",
            if known.is_empty() { "none yet".to_string() } else { known.join(", ") }
        ));
    };

    let directory = PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("embedded-webgl");
    let stamp = directory.join("sha256");
    if std::fs::read_to_string(&stamp).is_ok_and(|have| have.trim() == *expected) && directory.join(LIBRARY).exists() {
        return Ok(directory);
    }

    let bytes = match std::env::var_os("EWGL_PREBUILT_ARCHIVE") {
        Some(file) => std::fs::read(&file).map_err(|error| format!("EWGL_PREBUILT_ARCHIVE {}: {error}", Path::new(&file).display()))?,
        None => {
            let base = std::env::var("EWGL_PREBUILT_URL").unwrap_or_else(|_| format!("{RELEASES}/v{version}"));
            let address = format!("{}/{archive}", base.trim_end_matches('/'));
            download(&address).map_err(|error| {
                format!(
                    "could not get {address}: {error}\n\
                     Without a network: download that file yourself and set EWGL_PREBUILT_ARCHIVE to it, \
                     or set EWGL_LIB_DIR to a directory with your own build of {LIBRARY}."
                )
            })?
        }
    };
    let sum = Sha256::digest(&bytes).iter().map(|byte| format!("{byte:02x}")).collect::<String>();
    if sum != *expected {
        return Err(format!("{archive}: its SHA-256 is {sum}, and prebuilt.sha256 of this crate says {expected}.  The file is not the one this version was published with."));
    }

    // Into a new directory, then renamed: a build that was interrupted leaves no half of it.
    let fresh = directory.with_extension("new");
    let _ = std::fs::remove_dir_all(&fresh);
    std::fs::create_dir_all(&fresh).map_err(|error| format!("{}: {error}", fresh.display()))?;
    tar::Archive::new(flate2::read::GzDecoder::new(&bytes[..])).unpack(&fresh).map_err(|error| format!("{archive}: {error}"))?;
    if !fresh.join(LIBRARY).exists() {
        return Err(format!("{archive} has no {LIBRARY}"));
    }
    std::fs::write(fresh.join("sha256"), expected).map_err(|error| error.to_string())?;
    let _ = std::fs::remove_dir_all(&directory);
    std::fs::rename(&fresh, &directory).map_err(|error| format!("{}: {error}", directory.display()))?;
    Ok(directory)
}

/// The bytes at an https:, http: or file: address.
fn download(address: &str) -> Result<Vec<u8>, String> {
    if let Some(path) = address.strip_prefix("file://") {
        return std::fs::read(path).map_err(|error| error.to_string());
    }
    let response = ureq::get(address).call().map_err(|error| error.to_string())?;
    let mut bytes = Vec::new();
    response.into_reader().take(1 << 30).read_to_end(&mut bytes).map_err(|error| error.to_string())?;
    Ok(bytes)
}
