#include <iostream>
#include <vector>
#include <memory>
#include <string>
using namespace std;
class Animal {
protected:
  string name;
public:
  Animal(string n) : name(n) {}
  virtual ~Animal() = default;
  virtual string speak() const = 0;
  string getName() const { return name; }
};
class Dog : public Animal {
  int tricks;
public:
  Dog(string n, int t) : Animal(n), tricks(t) {}
  string speak() const override { return "Woof"; }
};
template <class T>
class Stack {
  vector<T> items;
public:
  void push(const T& x) { items.push_back(x); }
  T pop();
  bool empty() const { return items.empty(); }
  int size() const;
};
template <class T> T Stack<T>::pop() { T x = items.back(); items.pop_back(); return x; }
template <class T> int Stack<T>::size() const { return items.size(); }
struct Pt { int x; int y; };
Pt mid(Pt a, Pt b) { return {(a.x + b.x) / 2, (a.y + b.y) / 2}; }
int& at(vector<int>& v, int i) { return v[i]; }
unique_ptr<int> make(int v) { auto p = make_unique<int>(v); return p; }
void noop() { return; }
int main() {
  vector<unique_ptr<Animal>> zoo;
  zoo.push_back(make_unique<Dog>("rex", 3));
  for (const auto& a : zoo) cout << a->getName() << " says " << a->speak() << "\n";
  Stack<int> st; st.push(1); st.push(2);
  int top = st.pop();
  Pt m = mid({0, 0}, {4, 6});
  vector<int> v(3);
  at(v, 1) = 9;
  auto up = make(4);
  unique_ptr<Pt> sp(new Pt{1, 2});
  noop();
  int x = 3;
  int& rx = x;
  rx += 1;
  int* px = new int[3]{1, 2, 3};
  delete[] px;
  if (x > 2)
    if (x > 3) cout << "big";
    else cout << "mid";
  else cout << "small";
  cout << " " << top << st.size() << " " << m.x << m.y << v[1] << *up << sp->y << x << endl;
}
