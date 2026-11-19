// Needs libdep.so: loading it loads libdep.so first, from its run path ($ORIGIN).
extern int dep_value;
int dep_twice(int);
int use_dep(int x) { dep_value++; return dep_twice(x); }
void *use_dep_fn(void) { return (void *)dep_twice; }
