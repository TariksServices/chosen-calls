import { redirect } from "next/navigation";

// Middleware already bounces signed-out visitors to /login; anyone who
// reaches this root is signed in and belongs on the calls list.
export default function Home() {
  redirect("/calls");
}
