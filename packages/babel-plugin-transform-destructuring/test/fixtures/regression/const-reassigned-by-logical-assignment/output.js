function f(a) {
  function set() {
    x && (2, babelHelpers.readOnlyError("x"));
  }
  var x = a.x;
  set();
  return x;
}
