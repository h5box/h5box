# CMake toolchain file for h5box WALI (wasm32-unknown-linux-muslwali) inside h5box-toolchain:sc3
set(CMAKE_SYSTEM_NAME Linux)
set(CMAKE_SYSTEM_PROCESSOR wasm32)

set(CMAKE_C_COMPILER /opt/wali/bin/wali-cc)
set(CMAKE_CXX_COMPILER /opt/wali/bin/wali-c++)
set(CMAKE_AR /opt/llvm/bin/llvm-ar CACHE FILEPATH "" FORCE)
set(CMAKE_RANLIB /opt/llvm/bin/llvm-ranlib CACHE FILEPATH "" FORCE)
set(CMAKE_NM /opt/llvm/bin/llvm-nm CACHE FILEPATH "" FORCE)
set(CMAKE_STRIP /opt/llvm/bin/llvm-strip CACHE FILEPATH "" FORCE)

set(CMAKE_SYSROOT /opt/wali/sysroot)
set(CMAKE_FIND_ROOT_PATH /opt/wali/sysroot)
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_PACKAGE BOTH)

# Cross-compiling: do not try to run try_run executables, and let Threads find libc pthreads
set(CMAKE_HAVE_LIBC_PTHREAD 1 CACHE INTERNAL "")
set(THREADS_PREFER_PTHREAD_FLAG ON CACHE BOOL "")
set(CMAKE_THREAD_LIBS_INIT "" CACHE INTERNAL "")
set(CMAKE_HAVE_THREADS_LIBRARY 1 CACHE INTERNAL "")
set(CMAKE_USE_PTHREADS_INIT 1 CACHE INTERNAL "")
set(Threads_FOUND TRUE CACHE BOOL "")
