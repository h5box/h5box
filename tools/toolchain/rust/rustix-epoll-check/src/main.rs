//! Exercise rustix 1.1 with two ready descriptors in a single epoll wait.
//! Run on native x86-64 Linux and on WALI with patch-rustix.sh --wali-epoll.

use rustix::buffer::spare_capacity;
use rustix::event::epoll;
use rustix::io::write;
use rustix::pipe::pipe;
use std::io::Result;
use std::mem::{align_of, offset_of, size_of};

fn main() -> Result<()> {
    let epoll = epoll::create(epoll::CreateFlags::CLOEXEC)?;
    let pipes = [pipe()?, pipe()?];
    let tokens = [0x0123_4567_89ab_cdef, 0xfedc_ba98_7654_3210];
    for ((reader, writer), token) in pipes.iter().zip(tokens) {
        epoll::add(
            &epoll,
            reader,
            epoll::EventData::new_u64(token),
            epoll::EventFlags::IN,
        )?;
        assert_eq!(write(writer, b"x")?, 1);
    }

    let mut events = Vec::with_capacity(pipes.len());
    epoll::wait(&epoll, spare_capacity(&mut events), None)?;
    assert_eq!(events.len(), pipes.len());
    let mut received = Vec::new();
    for event in events {
        let flags = event.flags;
        assert!(flags.contains(epoll::EventFlags::IN));
        received.push(event.data.u64());
    }
    received.sort_unstable();
    assert_eq!(received, tokens);
    assert_eq!(size_of::<epoll::Event>(), 12);
    assert_eq!(align_of::<epoll::Event>(), 1);
    assert_eq!(offset_of!(epoll::Event, data), 4);
    println!("rustix 1.1: packed epoll layout and two ready events OK");
    Ok(())
}
