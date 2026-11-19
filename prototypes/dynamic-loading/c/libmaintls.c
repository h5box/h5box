// A thread-local variable of the main program used from a side module: the
// loader has to give each thread's instance that thread's address.
extern _Thread_local int main_tls;
int maintls_get(void) { return main_tls; }
void maintls_set(int v) { main_tls = v; }
