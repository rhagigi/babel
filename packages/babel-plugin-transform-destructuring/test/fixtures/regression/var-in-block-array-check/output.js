function f() {
  {
    var x = [1, 2];
  }
  var _x = babelHelpers.slicedToArray(x, 2),
    p = _x[0],
    q = _x[1];
  return g.apply(void 0, x.concat([p, q]));
}
