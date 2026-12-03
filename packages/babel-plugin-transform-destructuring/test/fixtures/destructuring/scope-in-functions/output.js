function component(props) {
  var items = props.items,
    _props$onSelect = props.onSelect,
    onSelect = _props$onSelect === void 0 ? () => {} : _props$onSelect;
  var _useState = useState(items[0]),
    _useState2 = babelHelpers.slicedToArray(_useState, 2),
    selected = _useState2[0],
    setSelected = _useState2[1];
  var handlers = [];
  var _loop = function () {
    var _item = item,
      id = _item.id,
      _item$label = _item.label,
      label = _item$label === void 0 ? id : _item$label;
    handlers.push(() => onSelect(id, label, selected));
  };
  for (var item of items) {
    _loop();
  }
  {
    var _items = props.nested.items;
    var _items2 = babelHelpers.slicedToArray(_items, 1),
      _items2$ = _items2[0],
      first = _items2$ === void 0 ? selected : _items2$;
    handlers.push(() => first);
  }
  var count = props.count;
  if (count > 1) 1, babelHelpers.readOnlyError("count");
  return [handlers, setSelected];
}
var named = function named(o) {
  var named;
  var a = o.a,
    _o$b = o.b,
    b = _o$b === void 0 ? a : _o$b;
  var _loop2 = function () {
    var _b$i = babelHelpers.slicedToArray(b[i], 1),
      x = _b$i[0];
    setTimeout(() => x + named);
  };
  for (var i = 0; i < a; i++) {
    _loop2();
  }
};
function redeclared(o) {
  var c = 1;
  c = 2;
  var c = o.c,
    d = o.d;
  if (o) {
    var e = o.e;
  }
  return () => c + d + e;
}
