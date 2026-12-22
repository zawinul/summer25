aws s3 sync . s3://summer2025/beta  --profile paolo --exclude ".git/*" --exclude "old/*" --exclude ".vscode/*" --exclude "jump/*" --exclude ".claude/*" --exclude CLAUDE.md --exclude "*.pem" 
aws cloudfront create-invalidation --profile paolo --distribution-id E2JWA9LYKXJDBA --paths "/*"

