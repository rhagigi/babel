function f() {
  const { a } = a++;
  for (;;) g(function () { a = 1; });
}
