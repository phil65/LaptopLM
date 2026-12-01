import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export default function Home() {
  return (
    <main className="flex flex-1 items-center justify-center p-6">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>
            <h1 className="text-2xl font-semibold">💻 LaptopLM</h1>
          </CardTitle>
          <CardDescription>A NotebookLM-style research notebook.</CardDescription>
        </CardHeader>
      </Card>
    </main>
  );
}
