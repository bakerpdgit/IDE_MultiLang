#include <iostream>
#include <vector>
#include <algorithm>
#include <queue>
#define F first
#define S second
#define int long long
#define pb push_back
#define all(x) (x).begin(), (x).end()
using namespace std;
typedef pair<int,int> pii;
const int MOD = 1e9 + 7;
int g = 5;
vector<int> adj[10];
int dist[10];
void bfs(int s) {
  queue<int> q; q.push(s);
  fill(dist, dist + 10, -1);
  dist[s] = 0;
  while (!q.empty()) {
    int u = q.front(); q.pop();
    for (int v : adj[u]) if (dist[v] < 0) { dist[v] = dist[u] + 1; q.push(v); }
  }
}
signed main() {
  ios_base::sync_with_stdio(0); cin.tie(0);
  int n, m; cin >> n >> m;
  for (int i = 0; i < m; i++) { int a, b; cin >> a >> b; adj[a].pb(b); adj[b].pb(a); }
  bfs(0);
  vector<pii> ps;
  for (int i = 0; i < n; i++) ps.pb({dist[i], i});
  sort(all(ps));
  for (auto [d, i] : ps) cout << i << ":" << d << " ";
  cout << "\n";
  priority_queue<pii, vector<pii>, greater<pii>> pq;
  pq.push({3, 1}); pq.push({1, 2});
  cout << pq.top().F << " " << pq.top().S << " " << g << " " << MOD % 1000 << endl;
  return 0;
}
