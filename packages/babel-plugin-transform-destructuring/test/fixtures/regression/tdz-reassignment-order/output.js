function f() {
  var a = babelHelpers.temporalUndefined;
  var _a = babelHelpers.tdz("a"),
    a = _a.a;
  for (;;) g(function () {
    babelHelpers.temporalRef(a, "a");
    1, babelHelpers.readOnlyError("a");
  });
}
