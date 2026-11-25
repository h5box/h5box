//! Run on native x86-64 Linux and as a prepared WALI program in h5box.
//! Both should print the same result.

use linux_raw_sys::{general as raw, net as raw_net};
use rustix::event::epoll;
use rustix::fs::{fstat, memfd_create, MemfdFlags};
use rustix::io::{ioctl_fionread, Errno};
use rustix::net::{
    recvmsg, sendmsg, socketpair, AddressFamily, RecvAncillaryBuffer, RecvAncillaryMessage,
    RecvFlags, SendAncillaryBuffer, SendAncillaryMessage, SendFlags, SocketFlags, SocketType,
};
use rustix::thread::{futex, gettid};
use rustix::time::Timespec;
use std::io::{IoSlice, IoSliceMut, Result, Write};
use std::mem::{offset_of, size_of};
use std::os::fd::AsFd;
use std::sync::atomic::AtomicU32;

fn check_layouts() {
    assert_eq!(size_of::<raw::__kernel_long_t>(), 8);
    assert_eq!((size_of::<raw::epoll_event>(), offset_of!(raw::epoll_event, data)), (12, 4));
    assert_eq!((size_of::<raw::__kernel_timespec>(), offset_of!(raw::__kernel_timespec, tv_nsec)), (16, 8));
    assert_eq!(size_of::<raw::open_how>(), 24);
    assert_eq!(size_of::<raw::iovec>(), 2 * size_of::<usize>());
    assert_eq!((size_of::<raw_net::cmsghdr>(), offset_of!(raw_net::cmsghdr, cmsg_level)), (16, 8));

    let msg_layout = (
        size_of::<raw_net::msghdr>(),
        offset_of!(raw_net::msghdr, msg_iovlen),
        offset_of!(raw_net::msghdr, msg_control),
        offset_of!(raw_net::msghdr, msg_flags),
    );
    #[cfg(target_arch = "x86_64")]
    assert_eq!(msg_layout, (56, 24, 32, 48));
    #[cfg(target_arch = "wasm32")]
    assert_eq!(msg_layout, (36, 12, 20, 32));
}

fn check_fd_passing() -> Result<()> {
    let (a, b) = socketpair(AddressFamily::UNIX, SocketType::STREAM, SocketFlags::CLOEXEC, None)?;
    let ep = epoll::create(epoll::CreateFlags::CLOEXEC)?;
    let token = 0x1234_5678_9abc_def0;
    epoll::add(&ep, &b, epoll::EventData::new_u64(token), epoll::EventFlags::IN)?;

    let fd = memfd_create("rustix-038", MemfdFlags::CLOEXEC)?;
    assert_eq!(rustix::io::write(&fd, b"test")?, 4);
    let mut control = [0; rustix::cmsg_space!(ScmRights(1))];
    let mut send = SendAncillaryBuffer::new(&mut control);
    let fds = [fd.as_fd()];
    assert!(send.push(SendAncillaryMessage::ScmRights(&fds)));
    assert_eq!(sendmsg(&a, &[IoSlice::new(b"WALI")], &mut send, SendFlags::empty())?, 4);

    let mut events = epoll::EventVec::with_capacity(2);
    epoll::wait(&ep, &mut events, 1000)?;
    let event = events.iter().next().expect("socket readiness");
    let flags = event.flags;
    assert!(flags.contains(epoll::EventFlags::IN));
    assert_eq!(event.data.u64(), token);
    assert_eq!(ioctl_fionread(&b)?, 4);

    let mut data = [0; 4];
    let mut control = [0; rustix::cmsg_space!(ScmRights(1))];
    let mut recv = RecvAncillaryBuffer::new(&mut control);
    let msg = recvmsg(&b, &mut [IoSliceMut::new(&mut data)], &mut recv, RecvFlags::empty())?;
    assert_eq!(msg.bytes, 4);
    assert_eq!(&data, b"WALI");
    let Some(RecvAncillaryMessage::ScmRights(mut received)) = recv.drain().next() else {
        panic!("no received file descriptor");
    };
    assert_eq!(fstat(received.next().expect("one descriptor"))?.st_size, 4);
    assert!(received.next().is_none());
    Ok(())
}

fn main() -> Result<()> {
    check_layouts();
    check_fd_passing()?;
    assert_eq!(gettid(), rustix::process::getpid());

    let state = AtomicU32::new(0);
    let flags = futex::Flags::PRIVATE;
    let timeout = Timespec { tv_sec: 0, tv_nsec: 1_000_000 };
    assert_eq!(futex::wait(&state, flags, 0, Some(timeout)), Err(Errno::TIMEDOUT));
    assert_eq!(futex::wake(&state, flags, 1)?, 0);

    let mut file = tempfile::tempfile()?;
    file.write_all(b"test")?;
    assert_eq!(file.metadata()?.len(), 4);
    println!("rustix 0.38: ABI, epoll, SCM_RIGHTS, ioctl, futex, gettid and tempfile OK");
    Ok(())
}
