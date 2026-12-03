function f(a) {
  var x = babelHelpers.temporalUndefined;
  babelHelpers.tdz("x") === null || babelHelpers.temporalRef(x, "x") === void 0 || babelHelpers.temporalRef(x, "x").y;
  var x = a.x;
  return x;
}
