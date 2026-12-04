#include <cstdio>
#include <cstring>
#include <cstdlib>
struct Node { int val; Node *left, *right; Node(int v) : val(v), left(nullptr), right(nullptr) {} };
Node* insert(Node* root, int v) {
  if (!root) return new Node(v);
  if (v < root->val) root->left = insert(root->left, v);
  else root->right = insert(root->right, v);
  return root;
}
void inorder(Node* r) { if (!r) return; inorder(r->left); printf("%d ", r->val); inorder(r->right); }
void freeAll(Node* r) { if (r) { freeAll(r->left); freeAll(r->right); delete r; } }
int cmp(const void* a, const void* b) { return *(const int*)a - *(const int*)b; }
int apply(int (*f)(int), int x) { return f(x); }
int sq(int x) { return x * x; }
int main() {
  char name[20];
  int n;
  scanf("%s %d", name, &n);
  int arr[5] = {5, 3, 9, 1, 7};
  qsort(arr, 5, sizeof(int), cmp);
  Node* root = nullptr;
  for (int i = 0; i < 5; i++) root = insert(root, arr[i]);
  inorder(root);
  printf("\n%s %zu %d\n", name, strlen(name), apply(sq, n));
  const char* msg = "done";
  int i = 0;
again:
  i++;
  if (i < 3) goto again;
  printf("%s %d\n", msg, i);
  freeAll(root);
  return 0;
}
