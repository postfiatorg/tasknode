# Task Node component manifests

Start with `priorities.toml` for the three operations most exposed to failures across service boundaries. Each entry points to its component's spec. The numbered rules there cite the implementation and its fixture coverage at a named revision.

`product.toml` describes this repository. Each `<component-id>/component.toml` gives the component's scope, spec, code paths and required reviews. Owners are left blank until assigned. A verification path identifies a test. Its presence alone makes no claim about the latest run.

## File ownership

Every file returned by `git ls-files --cached` must match exactly one literal component code path or one individual file in the product's `shared_paths`. A component path names a file or a whole directory. A shared file may serve the application shell, common inference or storage, or a surface shared across these seven components. Repository records are listed explicitly too. Spec and verification references link to evidence and do not create additional ownership claims.

When adding a file in a mixed directory, add its path to the responsible manifest or list it as shared. Stage the file before running the checker. Duplicate declarations, nested ownership claims, unused claims and uncovered files fail validation.

## Validation and review

Run `python3 -B scripts/test-check-superstructure.py`, `python3 -B scripts/test-component-ownership.py` and `scripts/check-superstructure --strict`. The existing repository workflow runs all three on a full-history checkout. Strict mode also requires current assurance records. Record a completed review under `<component-id>/audits/YYYY-MM-DD-method-slug.toml`, with the reviewed commit, scope, independent reviewer and findings. The checker derives staleness from Git. Harness scores belong to the exact spec text that was scored.

The checker, its assurance tests and its KPI validation module come from [postfiatorg/postfiatl1v2 at 19d6de1](https://github.com/postfiatorg/postfiatl1v2/tree/19d6de1ee57d0e373f4ec3d6527b7abdc6e96a8b). Task Node adds the Git-index ownership check to the command. The upstream CLI integration test uses a temporary fixture here because its original assertions named chain components and their historical audit counts. The remaining upstream tests preserve their original assertions. See `THIRD_PARTY_NOTICES.md` for the license.
