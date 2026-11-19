// An import nobody defines: dlopen() must fail (RTLD_NOW) and say which symbol.
extern int does_not_exist_anywhere(int);
int unres_call(int x) { return does_not_exist_anywhere(x); }
