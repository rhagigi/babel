function f(a) {
  var x = babelHelpers.temporalUndefined;
  for (var _ref of a) {
    var _ref2 = _ref;
    var _ref3 = babelHelpers.slicedToArray(_ref2, 1);
    babelHelpers.temporalRef(x, "x");
    _ref3[0], babelHelpers.readOnlyError("x");
  }
  var x = a.x;
}
