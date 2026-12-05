# Task Node component manifests

Start with `priorities.toml` for the three highest-risk operations. The seven core components have code-derived specs in `docs/specs/`. The other feature manifests point to their existing product documentation and tests. Each owner is the review contact from the repository's `.github/CODEOWNERS`.

## File ownership

Each file in the Git index has one owner. A component's `[code].paths` lists individual files or whole directories. Assign a feature's implementation, migrations, fixtures, scripts and operating units to the component that controls the behavior. For example, the task-generation component owns the credit gate that parks its queue, and deployment owns the system-status reader.

Use `product.toml`'s `shared_paths` only for individual files that serve multiple components. Examples include the HTTP boundary, the application shell, common inference transport and repository-wide policy. A product feature used from several screens still belongs to the component that implements it. Assistant chat owns I Ching. Research and decisions owns the index viewer. A component also owns its own manifest and files directly under its `audits/` directory. These records are outside the implementation paths so filing a review does not invalidate it.

Stage new files before running the checker. An unowned file, overlapping claims or a shared directory fails validation. Spec and verification references identify evidence without claiming the file a second time.

## Independent review

Each core component has an `audits/` directory. Its empty marker keeps the directory in Git. Only an independent review can supply a record. The filename is `YYYY-MM-DD-method-slug.toml`. Record the component, method, title, date, reviewed commit, reviewer and kind, independence, brief SHA-256, start and finish times, result and closing commits. The brief hash and times accept `not recorded` when unavailable. Count open and closed blockers, should-fix findings and nits. Use the reviewer's actual counts and list the files examined in `[scope].paths`.

| Method | Evidence the reviewer needs |
| --- | --- |
| `spec-fact-check` for each core component | Read each rule against the exact source and test assertions at the reviewed commit. Include the spec and its implementation and fixture paths, including evidence owned elsewhere. For deployment this includes the web entrypoint. Identify any untested branches. |
| `code-review` for task lifecycle and rewards, and for wallet and NAVCoin | Review the full set of declared implementation paths for each baseline. Record findings, their disposition and the commits checked for closure. |

Run `python3 -B scripts/test-check-superstructure.py`, `python3 -B scripts/test-component-ownership.py` and `scripts/check-superstructure --strict`. CI uses a full-history checkout so the checker can derive staleness from Git. Writing scores measure the exact document text and confer no assurance result.

The checker, its assurance tests and its KPI module come from [postfiatorg/postfiatl1v2 at 19d6de1](https://github.com/postfiatorg/postfiatl1v2/tree/19d6de1ee57d0e373f4ec3d6527b7abdc6e96a8b). Task Node adds the Git-index ownership check and permits an empty audit directory marker. The upstream CLI integration test uses a temporary fixture because its original assertions named chain components and historical audit counts. See `THIRD_PARTY_NOTICES.md` for the license.
