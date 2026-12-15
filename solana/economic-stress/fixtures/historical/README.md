# Historical price input

Place operator-supplied local CSV files here. Required header:

```csv
timestamp,sol_usd,xmr_usd
```

No historical price series is bundled with this repository. The framework must
not fabricate missing prices. Use a data-export pipeline with documented source
provenance, then pass the file explicitly:

```bash
npm run stress:historical -- --input fixtures/historical/prices.csv
```
