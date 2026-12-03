function f(a) {
  const x = a;
  const { v } = a;
  class Z {
    [x]() {}
    static {
      x++;
    }
  }
}
