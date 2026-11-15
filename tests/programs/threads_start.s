# Thread entry trampoline for threads.c.
#
# A new thread starts in a fresh instance of the module whose shadow-stack
# pointer still has the main thread's initial value. Before any C code runs
# we must point it at the stack allocated for this thread (the first word of
# the argument structure).

	.text
	.globaltype	__stack_pointer, i32
	.functype	thread_main (i32, i32) -> ()

	.globl	thread_trampoline
	.type	thread_trampoline,@function
thread_trampoline:
	.functype	thread_trampoline (i32, i32) -> ()
	local.get	1
	i32.load	0
	global.set	__stack_pointer
	local.get	0
	local.get	1
	call	thread_main
	end_function
