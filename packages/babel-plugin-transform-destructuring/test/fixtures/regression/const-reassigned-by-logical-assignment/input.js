function f(a) {
  function set() {
    x &&= 2;
  }
  const { x } = a;
  set();
  return x;
}
