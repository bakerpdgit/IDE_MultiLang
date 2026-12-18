/**
 * What the C++ standard library types a beginner meets have, for suggestions after `x.` (written by
 * hand: there is no compiler on the page to ask). Rows are [name, kind, static, type, signature] as in
 * javaMembers.json; T, K and V stand for the type's arguments.
 */
import type { MemberTable } from './declared';

type Row = [string, 'm' | 'f', 0 | 1, string, string];
const m = (ret: string, sig: string): Row => [sig.slice(0, sig.indexOf('(')), 'm', 0, ret, sig];
const f = (type: string, name: string): Row => [name, 'f', 0, type, name];

const iterators = (t: string): Row[] => [m(`iterator<${t}>`, 'begin()'), m(`iterator<${t}>`, 'end()')];
const sized: Row[] = [m('size_t', 'size()'), m('bool', 'empty()'), m('void', 'clear()')];

const stream: Row[] = [m('bool', 'good()'), m('bool', 'eof()'), m('bool', 'fail()'), m('void', 'clear()')];
const istream: Row[] = [
  ...stream,
  m('istream', 'get(char& c)'),
  m('int', 'get()'),
  m('istream', 'getline(char* s, streamsize n)'),
  m('istream', 'ignore(streamsize n = 1, int delim = EOF)'),
  m('int', 'peek()'),
  m('istream', 'read(char* s, streamsize n)'),
];
const ostream: Row[] = [...stream, m('ostream', 'put(char c)'), m('ostream', 'write(const char* s, streamsize n)'), m('ostream', 'flush()'), m('streamsize', 'precision(streamsize n)'), m('streamsize', 'width(streamsize n)')];
const file = (mode: string): Row[] => [m('void', `open(const string& name${mode})`), m('void', 'close()'), m('bool', 'is_open()')];

const vectorLike = (front: boolean): Row[] => [
  ...sized,
  ...iterators('T'),
  m('void', 'push_back(const T& value)'),
  m('void', 'pop_back()'),
  m('T', 'emplace_back(args...)'),
  m('T', 'at(size_t i)'),
  m('T', 'front()'),
  m('T', 'back()'),
  m('iterator<T>', 'insert(iterator pos, const T& value)'),
  m('iterator<T>', 'erase(iterator pos)'),
  m('iterator<T>', 'erase(iterator first, iterator last)'),
  m('void', 'resize(size_t n)'),
  m('void', 'assign(size_t n, const T& value)'),
  m('void', 'swap(other)'),
  ...(front ? [m('void', 'push_front(const T& value)'), m('void', 'pop_front()')] : [m('void', 'reserve(size_t n)'), m('size_t', 'capacity()'), m('T*', 'data()')]),
];

const setLike: Row[] = [
  ...sized,
  ...iterators('T'),
  m('pair<iterator<T>, bool>', 'insert(const T& value)'),
  m('size_t', 'erase(const T& value)'),
  m('iterator<T>', 'find(const T& value)'),
  m('size_t', 'count(const T& value)'),
  m('bool', 'contains(const T& value)'),
  m('iterator<T>', 'lower_bound(const T& value)'),
  m('iterator<T>', 'upper_bound(const T& value)'),
];

const mapLike: Row[] = [
  ...sized,
  ...iterators('pair<K, V>'),
  m('pair<iterator<pair<K, V>>, bool>', 'insert(pair<K, V> entry)'),
  m('pair<iterator<pair<K, V>>, bool>', 'emplace(const K& key, const V& value)'),
  m('size_t', 'erase(const K& key)'),
  m('iterator<pair<K, V>>', 'find(const K& key)'),
  m('size_t', 'count(const K& key)'),
  m('bool', 'contains(const K& key)'),
  m('V', 'at(const K& key)'),
  m('iterator<pair<K, V>>', 'lower_bound(const K& key)'),
  m('iterator<pair<K, V>>', 'upper_bound(const K& key)'),
];

const string: Row[] = [
  ...sized,
  ...iterators('char'),
  m('size_t', 'length()'),
  m('char', 'at(size_t i)'),
  m('char', 'front()'),
  m('char', 'back()'),
  m('string', 'substr(size_t pos, size_t count = npos)'),
  m('size_t', 'find(const string& s, size_t pos = 0)'),
  m('size_t', 'rfind(const string& s)'),
  m('size_t', 'find_first_of(const string& chars)'),
  m('size_t', 'find_last_of(const string& chars)'),
  m('string', 'append(const string& s)'),
  m('void', 'push_back(char c)'),
  m('void', 'pop_back()'),
  m('string', 'insert(size_t pos, const string& s)'),
  m('string', 'erase(size_t pos, size_t count)'),
  m('string', 'replace(size_t pos, size_t count, const string& s)'),
  m('int', 'compare(const string& s)'),
  m('bool', 'starts_with(const string& s)'),
  m('bool', 'ends_with(const string& s)'),
  m('const char*', 'c_str()'),
  m('void', 'resize(size_t n)'),
];

const adaptor = (top: string): Row[] => [m('size_t', 'size()'), m('bool', 'empty()'), m('void', 'push(const T& value)'), m('void', 'pop()'), m('T', `${top}()`)];

/** The types, by name without `std::`. */
export const CPP_MEMBERS: MemberTable = {
  string: { params: [], members: string },
  vector: { params: ['T'], members: vectorLike(false) },
  deque: { params: ['T'], members: vectorLike(true) },
  array: { params: ['T'], members: [m('size_t', 'size()'), m('bool', 'empty()'), m('T', 'at(size_t i)'), m('T', 'front()'), m('T', 'back()'), m('void', 'fill(const T& value)'), ...iterators('T')] },
  list: { params: ['T'], members: [...sized, ...iterators('T'), m('void', 'push_back(const T& value)'), m('void', 'push_front(const T& value)'), m('void', 'pop_back()'), m('void', 'pop_front()'), m('T', 'front()'), m('T', 'back()'), m('void', 'sort()'), m('void', 'reverse()'), m('void', 'remove(const T& value)')] },
  set: { params: ['T'], members: setLike },
  multiset: { params: ['T'], members: setLike },
  unordered_set: { params: ['T'], members: setLike },
  map: { params: ['K', 'V'], members: mapLike },
  multimap: { params: ['K', 'V'], members: mapLike },
  unordered_map: { params: ['K', 'V'], members: mapLike },
  pair: { params: ['K', 'V'], members: [f('K', 'first'), f('V', 'second')] },
  iterator: { params: ['T'], members: [] },
  queue: { params: ['T'], members: [...adaptor('front'), m('T', 'back()')] },
  stack: { params: ['T'], members: adaptor('top') },
  priority_queue: { params: ['T'], members: adaptor('top') },
  istream: { params: [], members: istream },
  ostream: { params: [], members: ostream },
  ifstream: { params: [], members: [...istream, ...file('')] },
  ofstream: { params: [], members: [...ostream, ...file(', ios::openmode mode = ios::out')] },
  fstream: { params: [], members: [...istream, ...ostream, ...file(', ios::openmode mode')] },
  stringstream: { params: [], members: [...istream, ...ostream, m('string', 'str()'), m('void', 'str(const string& s)')] },
  istringstream: { params: [], members: [...istream, m('string', 'str()'), m('void', 'str(const string& s)')] },
  ostringstream: { params: [], members: [...ostream, m('string', 'str()'), m('void', 'str(const string& s)')] },
};

/** Objects declared by the library: their types. */
export const CPP_GLOBALS: Record<string, string> = { cin: 'istream', cout: 'ostream', cerr: 'ostream', clog: 'ostream' };

/** What `std::` offers. */
export const CPP_STD = [
  ...['string', 'vector', 'map', 'set', 'unordered_map', 'unordered_set', 'pair', 'queue', 'stack', 'deque', 'priority_queue', 'array', 'list', 'multiset', 'multimap', 'ifstream', 'ofstream', 'fstream', 'stringstream', 'istringstream', 'ostringstream'].map((n) => [n, 'class'] as const),
  ...['cin', 'cout', 'cerr', 'endl'].map((n) => [n, 'variable'] as const),
  ...['getline', 'sort', 'reverse', 'find', 'count', 'max', 'min', 'swap', 'abs', 'sqrt', 'pow', 'to_string', 'stoi', 'stod', 'stoll', 'make_pair', 'max_element', 'min_element', 'accumulate', 'fixed', 'setprecision', 'setw', 'lower_bound', 'upper_bound', 'unique', 'fill', 'binary_search', 'next_permutation'].map((n) => [n, 'function'] as const),
];
