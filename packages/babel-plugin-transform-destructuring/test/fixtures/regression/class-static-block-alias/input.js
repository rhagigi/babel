function f(o) {
  class K {
    static {
      const { a, b } = this;
    }
  }
  const { c } = o;
}
