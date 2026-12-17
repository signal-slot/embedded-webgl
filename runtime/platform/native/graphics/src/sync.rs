// Locks and values made once, with or without the standard library.
//
// With std these are std's.  Without it (the `embedded` feature) a lock is
// the program's: ewgfx_platform_mutex_* (ewgl_graphics.h), which
// ../nativegraphics.cpp makes from std::mutex.  A spin lock would not do:
// on Zephyr a thread of higher priority that spins never lets the thread
// that holds the lock run again on the same CPU.
//
// A lock is not poisoned: a panic aborts without std, and with std the data
// these locks keep (caches) stays usable after one.

#[cfg(feature = "std")]
pub use std::sync::OnceLock;

#[cfg(feature = "std")]
pub struct Mutex<T>(std::sync::Mutex<T>);

#[cfg(feature = "std")]
impl<T> Mutex<T> {
    pub const fn new(value: T) -> Mutex<T> {
        Mutex(std::sync::Mutex::new(value))
    }

    pub fn lock(&self) -> std::sync::MutexGuard<'_, T> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[cfg(not(feature = "std"))]
pub use embedded::{Mutex, OnceLock};

#[cfg(not(feature = "std"))]
mod embedded {
    use core::cell::UnsafeCell;
    use core::ffi::c_void;
    use core::ops::{Deref, DerefMut};
    use core::ptr::null_mut;
    use core::sync::atomic::{AtomicBool, AtomicPtr, Ordering};

    unsafe extern "C" {
        fn ewgfx_platform_mutex_new() -> *mut c_void;
        fn ewgfx_platform_mutex_free(mutex: *mut c_void);
        fn ewgfx_platform_mutex_lock(mutex: *mut c_void);
        fn ewgfx_platform_mutex_unlock(mutex: *mut c_void);
    }

    /// A lock of the program, made when it is first taken, so that a static
    /// one can be made in a constant.
    pub struct Mutex<T> {
        raw: AtomicPtr<c_void>,
        value: UnsafeCell<T>,
    }

    // SAFETY: the value is only reached through a guard, while the lock is held.
    unsafe impl<T: Send> Send for Mutex<T> {}
    unsafe impl<T: Send> Sync for Mutex<T> {}

    impl<T> Mutex<T> {
        pub const fn new(value: T) -> Mutex<T> {
            Mutex { raw: AtomicPtr::new(null_mut()), value: UnsafeCell::new(value) }
        }

        fn raw(&self) -> *mut c_void {
            let raw = self.raw.load(Ordering::Acquire);
            if !raw.is_null() {
                return raw;
            }
            // SAFETY: a new lock, freed here or by Drop.
            let made = unsafe { ewgfx_platform_mutex_new() };
            assert!(!made.is_null(), "no memory for a lock");
            match self.raw.compare_exchange(null_mut(), made, Ordering::AcqRel, Ordering::Acquire) {
                Ok(_) => made,
                Err(other) => {
                    // Another thread made one first.
                    unsafe { ewgfx_platform_mutex_free(made) };
                    other
                }
            }
        }

        pub fn lock(&self) -> MutexGuard<'_, T> {
            let raw = self.raw();
            // SAFETY: `raw` is a lock of this object, valid until it is dropped.
            unsafe { ewgfx_platform_mutex_lock(raw) };
            MutexGuard { mutex: self, raw }
        }
    }

    impl<T> Drop for Mutex<T> {
        fn drop(&mut self) {
            let raw = *self.raw.get_mut();
            if !raw.is_null() {
                // SAFETY: nobody holds it: the object is being dropped.
                unsafe { ewgfx_platform_mutex_free(raw) };
            }
        }
    }

    pub struct MutexGuard<'a, T> {
        mutex: &'a Mutex<T>,
        raw: *mut c_void,
    }

    impl<T> Deref for MutexGuard<'_, T> {
        type Target = T;
        fn deref(&self) -> &T {
            // SAFETY: the lock is held.
            unsafe { &*self.mutex.value.get() }
        }
    }

    impl<T> DerefMut for MutexGuard<'_, T> {
        fn deref_mut(&mut self) -> &mut T {
            // SAFETY: the lock is held, and the guard is borrowed mutably.
            unsafe { &mut *self.mutex.value.get() }
        }
    }

    impl<T> Drop for MutexGuard<'_, T> {
        fn drop(&mut self) {
            // SAFETY: taken by Mutex::lock.
            unsafe { ewgfx_platform_mutex_unlock(self.raw) };
        }
    }

    /// A value made by the first thread that asks for it; the others wait.
    pub struct OnceLock<T> {
        done: AtomicBool,
        making: Mutex<()>,
        value: UnsafeCell<Option<T>>,
    }

    // SAFETY: the value is written once, under `making`, before `done` is
    // set; after that it is only read.
    unsafe impl<T: Send> Send for OnceLock<T> {}
    unsafe impl<T: Send + Sync> Sync for OnceLock<T> {}

    impl<T> OnceLock<T> {
        pub const fn new() -> OnceLock<T> {
            OnceLock { done: AtomicBool::new(false), making: Mutex::new(()), value: UnsafeCell::new(None) }
        }

        pub fn get_or_init(&self, make: impl FnOnce() -> T) -> &T {
            if !self.done.load(Ordering::Acquire) {
                let _making = self.making.lock();
                if !self.done.load(Ordering::Relaxed) {
                    // SAFETY: no other thread reads the value before `done`.
                    unsafe { *self.value.get() = Some(make()) };
                    self.done.store(true, Ordering::Release);
                }
            }
            // SAFETY: set above or by another thread before `done`, and never changed again.
            unsafe { (*self.value.get()).as_ref() }.expect("set before `done`")
        }
    }
}

/// The locks of the program, for `cargo test --no-default-features
/// --features embedded`: std's own, as ../nativegraphics.cpp does it.
#[cfg(all(test, not(feature = "std")))]
mod test_platform {
    extern crate std;
    use core::ffi::c_void;
    use std::boxed::Box;
    use std::sync::{Condvar, Mutex};

    struct Lock {
        held: Mutex<bool>,
        freed: Condvar,
    }

    #[unsafe(no_mangle)]
    extern "C" fn ewgfx_platform_mutex_new() -> *mut c_void {
        Box::into_raw(Box::new(Lock { held: Mutex::new(false), freed: Condvar::new() })).cast()
    }

    #[unsafe(no_mangle)]
    unsafe extern "C" fn ewgfx_platform_mutex_free(mutex: *mut c_void) {
        drop(unsafe { Box::from_raw(mutex.cast::<Lock>()) });
    }

    #[unsafe(no_mangle)]
    unsafe extern "C" fn ewgfx_platform_mutex_lock(mutex: *mut c_void) {
        let lock = unsafe { &*mutex.cast::<Lock>() };
        let mut held = lock.held.lock().unwrap();
        while *held {
            held = lock.freed.wait(held).unwrap();
        }
        *held = true;
    }

    #[unsafe(no_mangle)]
    unsafe extern "C" fn ewgfx_platform_mutex_unlock(mutex: *mut c_void) {
        let lock = unsafe { &*mutex.cast::<Lock>() };
        *lock.held.lock().unwrap() = false;
        lock.freed.notify_one();
    }
}
