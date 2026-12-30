//! Compiled-binary fixture (test code): linked against `libfixture.so`, which is deliberately not put in the artifact.
#[link(name = "fixture")]
extern "C" {
    fn fixture_answer() -> i32;
}

fn main() {
    println!("{}", unsafe { fixture_answer() });
}
