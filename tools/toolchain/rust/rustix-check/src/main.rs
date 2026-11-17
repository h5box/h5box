// terminal_size (what clap's wrap_help asks), tempfile and clap's wrapped
// help: on a terminal of 60 columns the help text is wrapped at 60, in a pipe
// at clap's default width.
use std::io::Write;

fn main() {
    let size = terminal_size::terminal_size().map(|(w, h)| (w.0, h.0));
    println!("terminal_size: {size:?}");

    let mut file = tempfile::tempfile().expect("tempfile");
    file.write_all(b"hello").expect("write");
    let dir = tempfile::tempdir().expect("tempdir");
    std::fs::write(dir.path().join("x"), b"y").expect("write in tempdir");
    let named = tempfile::NamedTempFile::new().expect("NamedTempFile");
    println!("tempfile: {} {}", dir.path().join("x").exists(), named.path().exists());

    let help = clap::Command::new("rustix-check")
        .about("A command whose help text is long enough that clap wraps it at the width of the terminal it measures.")
        .arg(clap::Arg::new("verbose").long("verbose").help("Print more about what happens, and keep printing it for a while."))
        .render_help();
    print!("{help}");
}
