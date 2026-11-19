// A minimal cdylib, the shape a PyO3 extension has: C entry points, std inside.
use std::cell::Cell;
static mut COUNTER: i32 = 0;
thread_local! { static T: Cell<i32> = Cell::new(5); }
#[no_mangle]
pub extern "C" fn rs_add(a: i32, b: i32) -> i32 { a + b }
#[no_mangle]
pub extern "C" fn rs_bump() -> i32 { unsafe { COUNTER += 1; COUNTER } }
#[no_mangle]
pub extern "C" fn rs_vec(n: i32) -> i32 { let v: Vec<i32> = (0..n).collect(); v.iter().sum() }
#[no_mangle]
pub extern "C" fn rs_tls() -> i32 { T.with(|t| { t.set(t.get() + 1); t.get() }) }
#[no_mangle]
pub extern "C" fn rs_hello() { println!("hello from a Rust cdylib"); }
#[no_mangle]
pub extern "C" fn rs_fmt(x: f64) -> i32 { format!("{x:.3}").len() as i32 }
