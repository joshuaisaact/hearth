# Microsandbox runtime

1. Add opt-in SDK factories and keep the existing Flint path intact.
2. Map the local SDK and interactive shell. Keep native bindings optional for Flint.
3. Test runtime selection without KVM. Exercise isolation, PTYs, checkpoint recovery,
   parallel forks and host memory on a KVM runner. Document limitations.
