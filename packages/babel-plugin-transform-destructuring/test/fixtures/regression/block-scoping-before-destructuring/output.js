function f(xs) {
  for (var x of xs) {
    var c = x.c;
    var d = c.d;
    use(d);
  }
}
