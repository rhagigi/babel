function component(props) {
  const { items, onSelect = () => {} } = props;
  const [selected, setSelected] = useState(items[0]);
  const handlers = [];
  for (const item of items) {
    const { id, label = id } = item;
    handlers.push(() => onSelect(id, label, selected));
  }
  {
    const { items } = props.nested;
    let [first = selected] = items;
    handlers.push(() => first);
  }
  const { count } = props;
  if (count > 1) count = 1;
  return [handlers, setSelected];
}

const named = function named(o) {
  var named;
  const { a, b = a } = o;
  for (let i = 0; i < a; i++) {
    const [x] = b[i];
    setTimeout(() => x + named);
  }
};

function redeclared(o) {
  var c = 1;
  c = 2;
  var { c, d } = o;
  if (o) {
    var { e } = o;
  }
  return () => c + d + e;
}
