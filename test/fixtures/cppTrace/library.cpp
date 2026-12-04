#include <iostream>
#include <string>
#include <map>
#include <set>
#include <unordered_map>
#include <list>
#include <deque>
#include <functional>
#include <sstream>
#include <array>
#include <vector>
using namespace std;
enum class Colour { Red, Green };
enum Day { Mon = 1, Tue };
class Account {
public:
  Account(string owner, double balance) : owner_(owner), balance_(balance) {}
  void deposit(double x) { balance_ += x; }
  double balance() const { return balance_; }
  const string& owner() const { return owner_; }
  bool operator<(const Account& o) const { return balance_ < o.balance_; }
  friend ostream& operator<<(ostream& os, const Account& a) { return os << a.owner_ << "=" << a.balance_; }
  static int created;
private:
  string owner_;
  double balance_;
  int history[3] = {0, 0, 0};
};
int Account::created = 0;
namespace util {
  int twice(int x) { return 2 * x; }
  constexpr int cube(int x) { return x * x * x; }
}
struct Matrix { array<array<int, 2>, 2> m{}; Matrix operator*(const Matrix& o) const { Matrix r; for (int i = 0; i < 2; i++) for (int j = 0; j < 2; j++) for (int k = 0; k < 2; k++) r.m[i][j] += m[i][k] * o.m[k][j]; return r; } };
auto fib(int n) -> long long { return n < 2 ? n : fib(n - 1) + fib(n - 2); }
template <typename... Ts> int countArgs(Ts... args) { return sizeof...(args); }
int main() {
  Account a("ann", 10), b("bob", 5);
  a.deposit(2.5);
  set<Account> s{a, b};
  cout << *s.begin() << " " << a << endl;
  map<string, set<int>> idx;
  idx["x"].insert(3); idx["x"].insert(1);
  unordered_map<int, string> um{{1, "one"}};
  list<int> li{1, 2, 3}; deque<int> dq{4, 5};
  vector<bool> flags(3, true); flags[1] = false;
  function<int(int)> fact = [&](int n) { return n <= 1 ? 1 : n * fact(n - 1); };
  static int calls = 0; calls++;
  Colour c = Colour::Green; Day d = Tue;
  constexpr int k = util::cube(2);
  int arr[k];
  for (int i = 0; i < k; i++) arr[i] = i;
  Matrix m; m.m = {{{1, 1}, {1, 0}}}; Matrix p = m * m;
  string line; getline(cin, line);
  stringstream ss(line); int sum = 0, x; while (ss >> x) sum += x;
  for (const auto& [key, vals] : idx) cout << key << vals.size();
  cout << " " << um[1] << li.back() << dq.front() << flags[1] << fact(5) << " " << (int)c << d << arr[7]
       << " " << p.m[0][0] << " " << fib(10) << " " << countArgs(1, 2, 3) << " " << sum << " " << util::twice(calls) << endl;
  return 0;
}
